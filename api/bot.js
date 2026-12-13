/**
 * bot.js — game Telegram Bot (name/version come from BOT_NAME / BOT_VERSION)
 *
 * Install:
 *   npm install grammy
 *
 * Environment:
 *   BOT_TOKEN=your_telegram_bot_token
 *   GAME_URL=https://game-client-go-three.vercel.app
 *   BOT_NAME=Mesob Bingo        (optional, shown in messages)
 *   BOT_VERSION=v2             (optional, appended to the name)
 */
const { Bot, Api, webhookCallback, session, InputFile } = require("grammy");

const { I18N, tr, normLang, LANGS, SHOWN_LANGS, LANG_NAMES, BOT_NAME, BOT_VERSION, BOT_TITLE } = require("../i18n");   // all texts live in i18n.js

// language cache (5 minutes) so the menu does not add a database call every time
const langCache = new Map();
// T(ctx, key, ...args): text of one screen in the language of the user who pressed the button
// phone-number accounts are shown the way people write them (0901011284, not 251901011284); bank accounts stay as they are
function displayAccountNumber(n) {
  const s = String(n || "").trim();
  const digits = s.replace(/[\s\-()]/g, "");
  const m = digits.match(/^(?:\+?251)(\d{9})$/);
  return m ? "0" + m[1] : s;
}

// first name of the account owner (first_name column, else the first word of account_name); "" when unknown
function accountOwnerFirstName(acc) {
  const f = String((acc && acc.first_name) || "").trim() || String((acc && acc.account_name) || "").trim().split(/\s+/)[0] || "";
  return f;
}

// payment method / type names in the user's language (fall back to the other language when one is missing)
function pmName(pm, lang) { return (lang === "am" ? (pm.amharic_name || pm.name) : (pm.name || pm.amharic_name)) || ""; }
function pmTypeName(t, lang) { return (lang === "am" ? (t.amharic_name || t.name) : (t.name || t.amharic_name)) || ""; }

async function T(ctx, key, ...args) { return tr(await getLang(ctx.from.id), key, ...args); }

async function getLang(telegramId) {
  const hit = langCache.get(telegramId);
  if (hit && Date.now() - hit.t < 5 * 60 * 1000) return hit.l;
  const l = await db.getUserLanguage(telegramId);
  langCache.set(telegramId, { l, t: Date.now() });
  return l;
}
function gameUrl(telegramId, lang) {
  return `${GAME_URL}?tid=${telegramId}` + `&lang=${normLang(lang)}`;
}
const db = require("../db");
const {  processDeposit, extractInvoiceNumber } = require("../deposit");
// ============================================================
// CONFIG
// ============================================================
const BOT_TOKEN =  process.env.BOT_TOKEN;
const GAME_URL = process.env.GAME_URL || "https://game-client-go-three.vercel.app";
// Picture sent with the welcome / home message on /start. It is embedded in welcome_image.js (next to db.js), so nothing
// has to be hosted. Optional: WELCOME_IMAGE_URL = a public https address to use instead. After the first upload Telegram's
// file_id is reused.
const WELCOME_IMAGE_URL = String(process.env.WELCOME_IMAGE_URL || "").trim();
let WELCOME_IMAGE_BUFFER = null;
try { WELCOME_IMAGE_BUFFER = require("../welcome_image"); } catch (e) { console.warn("welcome_image.js not found - /start will be sent without a picture"); }
let welcomeFileId = null;
if (!BOT_TOKEN) 
{
  throw new Error("BOT_TOKEN environment variable is missing");
}
const bot = new Bot(BOT_TOKEN);

// Player names are typed by players. Inside a Markdown message they could break the formatting (or fake bold / links),
// so the special characters are escaped before a name is put into a Markdown text.
function mdEsc(text) {
  return String(text ?? "").replace(/([_*`\[\]])/g, "\\$1");
}

// ============================================================
// MONEY RESTRICTIONS (financial_restrictions.sql)
// Main admin can block a user (or everybody) from deposit / withdraw /
// transfer-from-Main / transfer-from-Play. The database enforces it;
// the checks below only give friendly early messages.
// ============================================================
const FR_FEATURES = {
  d:  { key: "deposit",       en: "Deposit",                   am: "ገቢ (ዲፖዚት)",
        om: "Galchii (Deposit)", ti: "ኣታዊ (ዲፖዚት)", so: "Dhigasho (Deposit)", aa: "Galte (Deposit)" },
  w:  { key: "withdraw",      en: "Withdraw",                  am: "ወጪ (ዊዝድሮዋል)",
        om: "Baasii (Withdraw)", ti: "ወጻኢ (ዊዝድሮዋል)", so: "Lacag-bixis (Withdraw)", aa: "Mayso (Withdraw)" },
  tm: { key: "transfer_main", en: "Transfer from Main wallet", am: "ከዋና ሂሳብ ማስተላለፍ",
        om: "Herrega Guddaa irraa dabarsuu", ti: "ካብ ቀንዲ ሕሳብ ምስግጋር", so: "U wareejin Jeebka Weyn", aa: "Gita Wallet le maysa" },
  tp: { key: "transfer_play", en: "Transfer from Play wallet", am: "ከመጫወቻ ሂሳብ ማስተላለፍ",
        om: "Herrega Taphaa irraa dabarsuu", ti: "ካብ ናይ ጸወታ ሕሳብ ምስግጋር", so: "U wareejin Jeebka Ciyaarta", aa: "Digir Wallet le maysa" }
};
const FR_CODE_BY_KEY = Object.fromEntries(Object.entries(FR_FEATURES).map(([c, f]) => [f.key, c]));
const FR_ACTION_BY_CODE = { d: "deposit", w: "withdraw", tm: "transfer_main", tp: "transfer_play", t: "transfer", a: "all" };

// name of a restricted feature in the user's language (English when a language has no name for it)
function frFeatureName(f, lang) { return (f && (f[normLang(lang)] || f.en)) || ""; }

function restrictionText(feature, scope, lang = "en") {
  const f = FR_FEATURES[FR_CODE_BY_KEY[feature]] || { en: feature };
  return tr(lang, scope === "system" ? "fr_sys_off" : "fr_user_off", frFeatureName(f, lang));
}

// returns the message to show if this feature is blocked for this user, otherwise null.
// If the check itself fails we return null: the database still enforces the rule.
async function featureBlockedText(user, feature, lang = "en") {
  try {
    const st = await db.getFinancialStatus(user.id);
    if (st?.system?.[feature]?.enabled === false) return restrictionText(feature, "system", lang);
    if (st?.user?.[feature + "_blocked"] === true) return restrictionText(feature, "user", lang);
  } catch (err) {
    console.error("featureBlockedText error:", err.message);
  }
  return null;
}

async function replyIfFeatureBlocked(ctx, user, feature, lang = "en") {
  const text = await featureBlockedText(user, feature, lang);
  if (!text) return false;
  await respond("reply", ctx, text);
  return true;
}

function frAdminOnly(ctx) {
  return getCurrentAdmin(ctx).then((admin) => (admin && admin.admin_role === "main" ? admin : null));
}

function frUserScreen(status, userId) {
  const t = status.target || {};
  const u = status.user || {};
  const sys = status.system || {};
  const line = (code) => {
    const f = FR_FEATURES[code];
    const userOff = u[f.key + "_blocked"] === true;
    const sysOff = sys[f.key]?.enabled === false;
    return `${userOff ? "🚫" : "✅"} ${f.en}${sysOff ? "  _(paused for everyone)_" : ""}`;
  };
  const text =
    `💳 *Money restrictions*\n\n` +
    `👤 *${mdEsc(t.name || "Unknown")}*\n` +
    `📱 \`${displayAccountNumber(t.phone) || "N/A"}\`\n\n` +
    ["d", "w", "tm", "tp"].map(line).join("\n") +
    `\n\n✅ = allowed   🚫 = blocked for this user\n` +
    `Tap a button to switch it. The user gets a Telegram message.`;
  const btn = (code) => ({
    text: `${u[FR_FEATURES[code].key + "_blocked"] === true ? "✅ Allow" : "🚫 Block"} ${FR_FEATURES[code].en}`,
    callback_data: `fr_ut_${userId}_${code}`
  });
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        [btn("d"), btn("w")],
        [btn("tm")],
        [btn("tp")],
        [
          { text: "🚫 Block all transfers", callback_data: `fr_ux_${userId}_t_1` },
          { text: "✅ Allow all transfers", callback_data: `fr_ux_${userId}_t_0` }
        ],
        [
          { text: "🚫 Block everything", callback_data: `fr_ux_${userId}_a_1` },
          { text: "✅ Clear all", callback_data: `fr_ux_${userId}_a_0` }
        ],
        [{ text: "👤 Manage Another User", callback_data: "admin_manage_user" }],
        [{ text: "🏠 Home", callback_data: "admin_home" }]
      ]
    }
  };
}

function frSystemScreen(status, alerts = {}) {
  const sys = status.system || {};
  const onOff = (k) => (alerts[k] === true ? "🔔 ON" : "🔕 OFF");
  const alertBtn = (k, code) => ({
    text: `${ADMIN_ALERT_LABEL[k]}: ${alerts[k] === true ? "ON ➜ turn off" : "OFF ➜ turn on"}`,
    callback_data: `admin_alert_${code}`
  });
  const line = (code) => {
    const f = FR_FEATURES[code];
    return `${sys[f.key]?.enabled === false ? "⏸ PAUSED" : "✅ ON"}  ${f.en}`;
  };
  const btn = (code) => ({
    text: `${sys[FR_FEATURES[code].key]?.enabled === false ? "▶️ Resume" : "⏸ Pause"} ${FR_FEATURES[code].en}`,
    callback_data: `fr_st_${code}`
  });
  return {
    text:
      `⚙️ *System money controls*\n\n` +
      ["d", "w", "tm", "tp"].map(line).join("\n") +
      `\n\nPausing a feature stops it for *every* user. Withdrawals already requested stay pending.` +
      `\n\n*Admin alerts*\n` +
      `${onOff("deposit")}  📥 Deposits → main + deposit admins\n` +
      `_automatic deposit received, manual deposit requested_\n` +
      `${onOff("withdrawal")}  📤 Withdrawals → main + withdrawal admins\n` +
      `_automatic withdrawal approved (SEND THIS WITHDRAWAL NOW), manual withdrawal requested_`,
    reply_markup: {
      inline_keyboard: [
        [btn("d"), btn("w")],
        [btn("tm")],
        [btn("tp")],
        [
          { text: "⏸ Pause all transfers", callback_data: "fr_st_t" },
          { text: "▶️ Resume all transfers", callback_data: "fr_sr_t" }
        ],
        [
          { text: "⏸ Pause everything", callback_data: "fr_st_a" },
          { text: "▶️ Resume everything", callback_data: "fr_sr_a" }
        ],
        [alertBtn("deposit", "dep")],
        [alertBtn("withdrawal", "wd")],
        [{ text: "📏 Deposit / Withdraw / Transfer rules", callback_data: "admin_rl" }],
        [{ text: "🏠 Home", callback_data: "admin_home" }]
      ]
    }
  };
}

function frChangedLabels(changed) {
  return (changed || []).map((k) => {
    const f = FR_FEATURES[FR_CODE_BY_KEY[k]];
    return f ? f.en : k;
  });
}

async function frNotifyUser(telegramId, changed, blocked) {
  const labels = frChangedLabels(changed);
  if (!telegramId || !labels.length) return;
  const lang = await getLang(telegramId);
  const names = (changed || []).map((k) => {
    const f = FR_FEATURES[FR_CODE_BY_KEY[k]];
    return frFeatureName(f, lang) || k;
  }).join(lang === "am" || lang === "ti" ? "፣ " : ", ");
  const text = tr(lang, blocked ? "fr_added" : "fr_removed", names);
  try {
    await respond("send", telegramId, text, { parse_mode: "Markdown" });
  } catch (err) {
    console.error("Restriction notice could not be sent:", err.message);
  }
}

// ============================================================
// STATE
// ============================================================
const pendingPhone = {};   // (not used for registration any more: the contact button needs no state)
const pendingDeposit = {};

const pendingWithdrawal = {};
const pendingAdminWithdrawal  = {};
const pendingAdminAccount = {};
const pendingDelete = {};
const pendingAdminReject = {};
const pendingAdminAccountEdit = {};
const pendingAdminAccountDelete = {};
const pendingAdminUserSearch = new Map();
const pendingAdminRoleSearch = new Map();
const pendingBroadcastRecipient = new Map();
const pendingTransfer = {};
const pendingRemovedAccountSearch = new Map(); // admin telegramId -> expiry (ms)
const pendingGameLookup = new Map();           // admin telegramId -> { exp (ms), kind: "details" | "winner" }: waiting for a game ID (Statistics)
const pendingNameChange = new Map();           // player telegramId -> expiry (ms): waiting for the new name (Statistics > tap name)

// ============================================================
// CLEAR USER STATE
// ============================================================
function clearPendingState(telegramId) 
{
  delete pendingPhone[telegramId];
  delete pendingDelete[telegramId];
  delete pendingDeposit[telegramId];  
  delete pendingTransfer[telegramId];
  delete pendingWithdrawal[telegramId];  
  delete pendingAdminReject[telegramId];
  delete pendingAdminAccount[telegramId];
  pendingRemovedAccountSearch.delete(telegramId);
  pendingNameChange.delete(telegramId);
  pendingGameLookup.delete(telegramId);
  pendingDepositAmount.delete(String(telegramId));
  pendingDepositReason.delete(String(telegramId));
  pendingManualDepositRef.delete(String(telegramId));
  delete pendingAdminWithdrawal[telegramId];  
  delete pendingAdminAccountEdit[telegramId];
  delete pendingAdminAccountDelete[telegramId];  
 
  pendingAdminUserSearch.delete(telegramId);
  pendingAdminRoleSearch.delete(telegramId);
  pendingBroadcastRecipient.delete(telegramId);  
  refLookup.clear(telegramId);   // 🧾 Receipt lookup (ref_lookup.js)
}

// ============================================================
// BLOCKED USER GUARD
// ============================================================
// Blocked users cannot use bot features.
// /start is allowed through so the user receives the
// blocked-account message from the /start handler.

// ============================================================
// REGISTRATION: a new / unregistered user is asked to share the phone number (contact button) straight away
// ============================================================
function langHint(ctx) { return "en"; }   // English is the default until the user picks a language

function contactKeyboard(lang) {
  return {
    keyboard: [[{ text: tr(lang, "reg_btn_share"), request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true
  };
}

async function askForContact(ctx, again = false) {
  const lang = langHint(ctx);
  return respond("reply", ctx, 
    again ? tr(lang, "reg_again") : tr(lang, "reg_ask", mdEsc(BOT_TITLE)),
    { parse_mode: "Markdown", reply_markup: contactKeyboard(lang) }
  );
}

// the name comes from the Telegram profile, nobody has to type it
function telegramDisplayName(from) {
  const n = String(from?.first_name || "").replace(/\s+/g, " ").trim();
  return (n || "Player").slice(0, 30);
}

// ============================================================
// respond(): THE ONE PLACE every message the bot sends or edits goes through
//   respond("reply",    ctx, text, extra)               answer in the chat of the update           (was ctx.reply)
//   respond("edit",     ctx, text, extra)               edit the message a button was pressed on   (was ctx.editMessageText)
//   respond("send",     chatId, text, extra)            write to any user / admin by Telegram id   (was bot.api.sendMessage)
//   respond("editById", chatId, messageId, text, extra) edit a known message                       (was bot.api.editMessageText)
//   respond("photo",    chatId, photo, extra)           send a picture                             (was bot.api.sendPhoto)
// So the rules below (length limit, broken Markdown, "not modified", logging) exist once, not 360 times.
// ============================================================
const TELEGRAM_TEXT_LIMIT = 4096;
function tgErrorText(e) { return String((e && (e.description || e.message)) || ""); }

async function respond(mode, target, ...args) {
  const isCtx = target !== null && typeof target === "object";
  // 🔄 Refresh: the screen a Refresh button sends is put IN PLACE of the message the button was on (no new message).
  // Only the first screen (a text with buttons) of that press; error texts and later messages are still sent as new.
  if (mode === "reply" && isCtx && target.isRefreshPress && !target.refreshReplaced &&
      args[1] && args[1].reply_markup && args[1].reply_markup.inline_keyboard) {
    target.refreshReplaced = true;
    mode = "edit";
  }
  const textAt = mode === "editById" ? 1 : (mode === "photo" ? -1 : 0);
  if (textAt >= 0 && typeof args[textAt] !== "string") args[textAt] = String(args[textAt] ?? "");
  if (textAt >= 0 && args[textAt].length > TELEGRAM_TEXT_LIMIT) args[textAt] = args[textAt].slice(0, TELEGRAM_TEXT_LIMIT - 1) + "…";

  const run = (a) => {
    switch (mode) {
      case "reply":    return target.reply(...a);
      case "edit":     return target.editMessageText(...a);
      case "send":     return bot.api.sendMessage(target, ...a);
      case "editById": return bot.api.editMessageText(target, ...a);
      case "photo":    return bot.api.sendPhoto(target, ...a);
      default: throw new Error("respond(): unknown mode " + mode);
    }
  };
  const extraAt = mode === "editById" ? 2 : 1;

  try {
    return await run(args);
  } catch (e) {
    const d = tgErrorText(e);

    // 1) text with broken Markdown/HTML (a name with "_" or "*" ...): send it again as plain text rather than lose the message
    if (/can't parse entities/i.test(d) && args[extraAt] && args[extraAt].parse_mode) {
      console.warn("respond(): formatting rejected, sending as plain text:", d);
      const a = args.slice(); const x = { ...a[extraAt] }; delete x.parse_mode; a[extraAt] = x;
      return await run(a);
    }
    // 2) editing to the same text: nothing to do
    if ((mode === "edit" || mode === "editById") && /message is not modified/i.test(d)) return true;
    // 3) the message cannot be edited (a picture, too old, deleted): answer with a new message instead
    if (mode === "edit" && /(message to edit not found|there is no text in the message to edit|message can't be edited|MESSAGE_ID_INVALID)/i.test(d)) {
      return await target.reply(...args);
    }
    throw e;
  }
}

bot.use(session({  initial: () => (
  {
    paymentMethod: null,
    paymentType: null
  })}));

bot.use(async (ctx, next) => {
  try {
    const telegramId = ctx.from?.id;
    if (!telegramId)
    {
      return next();
    }
    const text = ctx.message?.text?.trim() || "";
    // Allow /start so blocked users see the blocked message
    if (text.startsWith("/start"))
    {
      return next();
    }
    const user = await db.getUserByTelegramId(telegramId);
    if (user?.is_blocked === true) 
    {
      // Callback buttons
      if (ctx.callbackQuery) {
        try {
          await ctx.answerCallbackQuery({
            text: "🚫 Your account is blocked.",
            show_alert: true
          });
        } catch (err) {}
        return;
      }
      // Normal messages / commands
      return respond("reply", ctx, "🚫 Your account has been blocked. Please contact support.");
    }
    if (user) db.touchUserLastSeen(telegramId, ctx.from?.username ?? null).catch(e => console.error("touchUserLastSeen:", e.message));
    // Not registered yet (private chat, a message or a button): ask for the phone number first.
    if (!user && ctx.chat?.type === "private" && (ctx.message || ctx.callbackQuery) && !ctx.message?.contact) {
      const existing = await db.getUserByTelegramIdIncludingInactive(telegramId);   // a paused account is a registered account
      if (!existing) {
        if (ctx.callbackQuery) { try { await ctx.answerCallbackQuery(); } catch (_) {} }
        return askForContact(ctx, true);
      }
    }
    return next();
  } catch (err) 
  {
    console.error("Blocked user guard error:", err);
    // Fail CLOSED: when the account state cannot be checked nobody is let through (a blocked user must not slip past an outage)
    try {
      if (ctx.callbackQuery) { await ctx.answerCallbackQuery({ text: tr(langHint(ctx), "busy_short"), show_alert: true }); return; }
      return respond("reply", ctx, tr(langHint(ctx), "busy"));
    } catch (_) { return; }
  }
});

// ============================================================
// ADMIN GATE (defence in depth)
// ============================================================
// Every button that belongs to the admin area is checked against the database BEFORE its handler runs, so a handler
// that forgets its own check (or a forged / replayed callback_data) can never be used by a normal user.
// The role rules inside each handler (main / withdrawal / broadcast / statistics) still apply on top of this.
// 🔄 Refresh buttons (any language): respond() shows their screen in place of the old one, see respond()
let refreshLabels = null;
function isRefreshLabel(text) {
  if (!refreshLabels) refreshLabels = new Set(["🔄 Refresh", ...LANGS.map((l) => tr(l, "btn_refresh"))].map((t) => String(t || "").trim()));
  return refreshLabels.has(String(text || "").trim());
}
bot.use((ctx, next) => {
  const cq = ctx.callbackQuery;
  if (cq && typeof cq.data === "string") {
    const rows = cq.message?.reply_markup?.inline_keyboard || [];
    ctx.isRefreshPress = rows.some((row) => (row || []).some((b) => b && b.callback_data === cq.data && isRefreshLabel(b.text)));
  }
  return next();
});

const ADMIN_CALLBACK_RE = /^(admin_|fr_|approve_withdrawal_|reject_withdrawal_|remove_admin_|set_admin_|broadcast_)/;

// Telegram takes only ONE answer per button press. Many admin handlers answer first (a plain "got it") and check the
// role afterwards, which left no way to show the ⛔ pop-up. So on admin buttons the plain answer waits a moment (or until
// the handler ends); a pop-up sent in the meantime (denyAccess) replaces it.
const CB_PLAIN_ACK_DELAY_MS = 1500;
bot.use(async (ctx, next) => {
  const data = ctx.callbackQuery?.data;
  if (typeof data !== "string" || !ADMIN_CALLBACK_RE.test(data)) return next();
  const send = ctx.answerCallbackQuery.bind(ctx);
  let answered = false, timer = null;
  const flush = () => { clearTimeout(timer); if (answered) return; answered = true; send().catch(() => {}); };
  ctx.answerCallbackQuery = (...args) => {
    if (answered) return Promise.resolve(true);
    if (!args.length || args[0] == null) { if (!timer) timer = setTimeout(flush, CB_PLAIN_ACK_DELAY_MS); return Promise.resolve(true); }
    clearTimeout(timer); answered = true;
    return send(...args);
  };
  ctx.cbAnswered = () => answered;
  try { return await next(); } finally { flush(); }
});

bot.use(async (ctx, next) => {
  const data = ctx.callbackQuery?.data;
  if (typeof data !== "string" || !ADMIN_CALLBACK_RE.test(data)) return next();
  let admin = null;
  try { admin = ctx.from?.id ? await db.getAdminByTelegramId(ctx.from.id) : null; }
  catch (err) { console.error("Admin gate lookup error:", err); }
  if (!admin) {
    console.warn(`[security] non-admin ${ctx.from?.id} pressed admin button "${data.slice(0, 40)}"`);
    await denyAccess(ctx);
    return;
  }
  return next();
});

// pressing any non-bonus button drops an open form (so a later message isn't swallowed by it)
bot.use(async (ctx, next) => {
  const data = ctx.callbackQuery?.data;
  if (typeof data === "string" && !data.startsWith("admin_bn") && !data.startsWith("admin_rl") && ctx.from && bnHint.size) {
    try {
      const sess = await db.getBonusAdminSession(ctx.from.id);
      if (sess) { await db.clearBonusAdminSession(sess.admin_user_id); bnHint.delete(sess.admin_user_id); }
    } catch (_) {}
  }
  return next();
});

async function cleanupExpiredAdminWithdrawalUI(telegramId) 
{
  const state = pendingAdminWithdrawal[telegramId];
  if (!state) 
  {
    return;
  }
  if (!state.claimedWithdrawals || !state.claimedWithdrawals.length) 
  {
    return;
  }
  if (state.claimExpiresAt && Date.now() < state.claimExpiresAt) 
  {
    return;
  }
  /*
   * Local lease expired.
   */
  state.claimedWithdrawals = [];
  state.claimExpiresAt = null;
  if (state.cleanupTimer) 
  {
    clearTimeout(state.cleanupTimer);
    state.cleanupTimer = null;
  }
  if (state.claimMessageId) 
  {
    try 
    {
          await bot.api.deleteMessage(telegramId, state.claimMessageId);
    } catch (err) 
    {
      try 
      {
        await respond("editById",  telegramId, state.claimMessageId, "⏱ *Withdrawal claim expired.*\n\n" + "The withdrawals were released for other admins.",
          {
            parse_mode: "Markdown"
          }
        );

      } catch (editError) 
      {
        console.error("Expired withdrawal UI cleanup failed:", editError);
      }
    }
    state.claimMessageId = null;
  }
}

function scheduleWithdrawalClaimCleanup(adminTelegramId) 
{
  const state = pendingAdminWithdrawal[adminTelegramId];
  if (!state) 
  {
    return;
  }
  /*
   * Don't create multiple timers for the same admin.
   */
  if (state.cleanupTimer) 
  {
    clearTimeout(state.cleanupTimer);
  }
  const expiresAt = state.claimExpiresAt;
  if (!expiresAt) 
  {
    return;
  }
  const delay =  Math.max(expiresAt - Date.now(), 1000);
  state.cleanupTimer = setTimeout(async () => {
        try {
          const currentState = pendingAdminWithdrawal[adminTelegramId];
          if (!currentState) {
            return;
          }

          /*
           * Clear the local state.
           */
          currentState.claimedWithdrawals =
            [];

          currentState.claimExpiresAt =
            null;

          currentState.cleanupTimer =
            null;

          /*
           * IMPORTANT:
           *
           * We do NOT modify the database here.
           *
           * The DB lease already expired.
           *
           * Another admin can claim these withdrawals.
           */

          /*
           * Delete the Telegram message.
           */
          if (
            currentState.claimMessageId
          ) {

            try {

              await bot.api.deleteMessage(
                adminTelegramId,
                currentState.claimMessageId
              );

            } catch (telegramError) {

              console.error(
                "Could not delete expired withdrawal message:",
                telegramError
              );

              /*
               * If Telegram won't let us delete it,
               * try editing it instead.
               */
              try {

                await respond("editById", 
                  adminTelegramId,
                  currentState.claimMessageId,
                  "⏱ *Withdrawal claim expired.*\n\n" +
                  "These withdrawals have been released and can be claimed by another admin.",
                  {
                    parse_mode: "Markdown"
                  }
                );

              } catch (editError) {

                console.error(
                  "Could not edit expired withdrawal message:",
                  editError
                );

              }
            }
          }

          currentState.claimMessageId =
            null;

        } catch (err) {

          console.error(
            "Withdrawal claim cleanup error:",
            err
          );

        }

      },
      delay
    );
}
// ============================================================
// BROADCAST SELECTION TEXT
// ============================================================

function getBroadcastSelectionText(
  draft
) {
  return (
    "📢 *Create Broadcast*\n\n" +

    `🖼 Image: ${
      draft.include_image
        ? "✅"
        : "❌"
    }\n` +

    `📝 Text: ${
      draft.include_text
        ? "✅"
        : "❌"
    }\n` +

    `🎮 Play Button: ${
      draft.include_button
        ? "✅"
        : "❌"
    }\n\n` +

    "Select the components you want."
  );
}


// ============================================================
// BROADCAST SELECTION KEYBOARD
// ============================================================

function getBroadcastSelectionKeyboard(
  draft
) {
  return {
    inline_keyboard: [

      [
        {
          text:
            draft.include_image
              ? "✅ 🖼 Image"
              : "🖼 Image",

          callback_data:
            "broadcast_toggle_image"
        },

        {
          text:
            draft.include_text
              ? "✅ 📝 Text"
              : "📝 Text",

          callback_data:
            "broadcast_toggle_text"
        }
      ],

      [
        {
          text:
            draft.include_button
              ? "✅ 🎮 Play Button"
              : "🎮 Play Button",

          callback_data:
            "broadcast_toggle_button"
        }
      ],

      [
        {
          text: "➡️ Continue",
          callback_data:
            "broadcast_continue"
        }
      ],

      [
        {
          text: "❌ Cancel",
          callback_data:
            "broadcast_cancel"
        }
      ]

    ]
  };
}
// ============================================================
// ADMIN AUTHORIZATION
// ============================================================
/**
 * Returns the currently logged-in admin from the database.
 *
 * Admin is determined by:
 *
 * users.is_admin = TRUE
 * users.is_active = TRUE
 * users.is_banned = FALSE
 *
 * There is NO hard-coded ADMIN_ID.
 */
async function getCurrentAdmin(ctx)
{
  if (!ctx || !ctx.from || !ctx.from.id) 
  {
    return null;
  }
  try 
  {
    const admin = await db.getAdminByTelegramId(ctx.from.id);
    return admin || null;
  } 
  catch (err) 
  {
    console.error("Admin lookup error:", err);
    return null;
  }
}

// ONE text for every "not allowed" case (not an admin, admin switched off, wrong admin role), in the user's language.
// A button press gets it as a pop-up box; typed commands / text answers get it as a message.
I18N.not_authorized = {
  ...(I18N.not_authorized || {}),   // other languages come from the language files
  en: "⛔ You are not authorized to do this.",
  am: "⛔ ይህንን ለማድረግ ፈቃድ የለዎትም።"
};

async function denyAccess(ctx) {
  let lang = "en";
  try { if (ctx?.from?.id) lang = await getLang(ctx.from.id); } catch (_) {}
  const text = tr(lang, "not_authorized");
  if (ctx?.callbackQuery && !(ctx.cbAnswered && ctx.cbAnswered())) {
    try { await ctx.answerCallbackQuery({ text, show_alert: true }); return null; } catch (_) {}
  }
  try { await respond("reply", ctx, text); } catch (_) {}
  return null;
}

async function getCurrentAdminPermission(ctx, permission) 
{
    const admin = await getCurrentAdmin(ctx);
    if (!admin) 
    {
        return denyAccess(ctx);
    }
    const role = admin.admin_role;
    const allowed =  role === "main" ||   (role === "broadcast" &&  permission === "broadcast") || (role === "statistics" && permission === "statistics") || (role === "withdrawal" &&    permission === "withdrawals") || (role === "deposit" && permission === "deposits");
    if (!allowed) 
    {
        return denyAccess(ctx);
    }
    return admin;
}

// ============================================================
// DEPOSIT RECEIPT CHECKS (before any money is credited)
// ============================================================
// approveDeposit() (db.js) already refuses a receipt number that was used before and checks that the money went to one
// of YOUR payment accounts. These extra checks stop old or unrelated receipts from being claimed:
//   * the payment must be "Completed"
//   * it must be recent (DEPOSIT_MAX_AGE_HOURS, default 24)
//   * optional: DEPOSIT_REQUIRE_PAYER_MATCH=1  -> the payer's phone (last 4 digits of the masked number on the receipt)
//     must be the phone the player registered with. Off by default because a relative may pay for the player.
//   * optional: DEPOSIT_MAX_ETB -> refuse a single deposit above this amount (it goes to manual review)
const DEPOSIT_MAX_AGE_HOURS = Number(process.env.DEPOSIT_MAX_AGE_HOURS) || 24;
const DEPOSIT_REQUIRE_PAYER_MATCH = process.env.DEPOSIT_REQUIRE_PAYER_MATCH === "1";
const DEPOSIT_MAX_ETB = Number(process.env.DEPOSIT_MAX_ETB) || 0;

// "15-10-2025 15:26:23" or "2025-10-15 15:26:23" (Ethiopia time, UTC+3) -> epoch ms, or null
function parseReceiptDate(text) {
  const t = String(text || "");
  let y, mo, d, h, mi, se;
  let m = t.match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (m) { [, d, mo, y, h, mi, se] = m.map(Number); }
  else {
    m = t.match(/(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (!m) return null;
    [, y, mo, d, h, mi, se] = m.map(Number);
  }
  const ms = Date.UTC(y, mo - 1, d, h - 3, mi, se || 0);   // Ethiopia = UTC+3
  return Number.isFinite(ms) ? ms : null;
}

// returns null when the receipt may be credited, or a short reason (for the log / main admin).
// A field the receipt page does not show at all is only logged (a layout change at the provider must not stop every
// deposit); a field that is shown and wrong is refused.
function checkReceiptForDeposit(receipt, user) {
  if (!receipt || typeof receipt !== "object") return "no receipt data";
  const status = String(receipt.transactionStatus || "").trim().toLowerCase();
  if (!status) console.warn(`[deposit] receipt ${receipt.receiptNo}: no transactionStatus on the receipt`);
  else if (status !== "completed") return `transaction status is "${receipt.transactionStatus}", not Completed`;

  const when = parseReceiptDate(receipt.paymentDate);
  if (when === null) console.warn(`[deposit] receipt ${receipt.receiptNo}: payment date unreadable: ${JSON.stringify(receipt.paymentDate)}`);
  else {
    const ageH = (Date.now() - when) / 3600000;
    if (ageH > DEPOSIT_MAX_AGE_HOURS) return `receipt is ${Math.round(ageH)} h old (limit ${DEPOSIT_MAX_AGE_HOURS} h)`;
    if (ageH < -1) return "payment date is in the future";
  }

  const amount = Number(String(receipt.settledAmount ?? "").replace(/[^0-9.]/g, ""));
  if (DEPOSIT_MAX_ETB > 0 && amount > DEPOSIT_MAX_ETB) return `amount ${amount} is above DEPOSIT_MAX_ETB ${DEPOSIT_MAX_ETB}`;

  if (DEPOSIT_REQUIRE_PAYER_MATCH) {
    const payer = String(receipt.payerTelebirrNo || "").replace(/\D/g, "").slice(-4);
    const mine = String(user?.phone || "").replace(/\D/g, "").slice(-4);
    if (!payer || !mine || payer !== mine) return "payer phone does not match the player's registered phone";
  }
  return null;
}

// ============================================================
// BROADCAST HELPERS
// ============================================================

// Text for one user: Amharic users get the Amharic text when the admin wrote one, everybody else gets English.
function broadcastTextFor(draft, lang) {
  return (lang === "am" && draft.message_am) ? draft.message_am : draft.message;
}

function getBroadcastKeyboard(
  draft,
  telegramId,
  lang
) {
  if (
    !draft ||
    draft.include_button !== true ||
    !draft.button_title
  ) {
    return undefined;
  }

  return {
    inline_keyboard: [
      [
        {
          text: draft.button_title,
          web_app: {
            url: gameUrl(telegramId, lang)
          }
        }
      ]
    ]
  };
}


// ------------------------------------------------------------
// Determine whether the draft is complete
// ------------------------------------------------------------

function isBroadcastDraftComplete(draft) {
  if (!draft) {
    return false;
  }

  // At least image OR text must exist.
  if (
    draft.include_image !== true &&
    draft.include_text !== true
  ) {
    return false;
  }

  if (
    draft.include_image === true &&
    !draft.image_url
  ) {
    return false;
  }

  if (
    draft.include_text === true &&
    !draft.message
  ) {
    return false;
  }

  if (
    draft.include_button === true &&
    !draft.button_title
  ) {
    return false;
  }

  return true;
}


// ------------------------------------------------------------
// Find the next thing the admin must provide
// ------------------------------------------------------------

function getNextBroadcastStep(draft) {
  if (
    draft.include_image === true &&
    !draft.image_url
  ) {
    return "image";
  }

  if (
    draft.include_text === true &&
    !draft.message
  ) {
    return "text";
  }

  // Amharic version of the text (optional: /skip stores '')
  if (
    draft.include_text === true &&
    draft.message &&
    draft.message_am == null
  ) {
    return "text_am";
  }

  if (
    draft.include_button === true &&
    !draft.button_title
  ) {
    return "button";
  }

  return "complete";
}


// ------------------------------------------------------------
// Ask admin for the next broadcast component
// ------------------------------------------------------------

async function continueBroadcastBuilder(
  ctx,
  adminTelegramId
) {
  const draft =
    await db.getBroadcastDraft(
      adminTelegramId
    );

  if (!draft) {
    return;
  }

  const nextStep =
    getNextBroadcastStep(draft);

  // ----------------------------------------------------------
  // IMAGE
  // ----------------------------------------------------------

  if (nextStep === "image") {
    await db.updateBroadcastStatus(
      adminTelegramId,
      "waiting_image"
    );

    return respond("reply", ctx, 
      "🖼 *Send the image*\n\n" +
      "This image will be included in the broadcast.\n\n" +
      "❌ Send /cancel to cancel.",
      {
        parse_mode: "Markdown"
      }
    );
  }

  // ----------------------------------------------------------
  // TEXT
  // ----------------------------------------------------------

  if (nextStep === "text") {
    await db.updateBroadcastStatus(
      adminTelegramId,
      "waiting_message"
    );

    return respond("reply", ctx, 
      "📝 *Send the broadcast message*\n\n" +
      "❌ Send /cancel to cancel.",
      {
        parse_mode: "Markdown"
      }
    );
  }

  // ----------------------------------------------------------
  // AMHARIC TEXT (optional)
  // ----------------------------------------------------------

  if (nextStep === "text_am") {
    await db.updateBroadcastStatus(
      adminTelegramId,
      "waiting_message_am"
    );

    return respond("reply", ctx, 
      "🇪🇹 *Send the Amharic version of the message*\n\n" +
      "Users who chose Amharic will get this text. Everybody else gets the English text.\n\n" +
      "⏭ Send /skip to send English only.\n" +
      "❌ Send /cancel to cancel.",
      {
        parse_mode: "Markdown"
      }
    );
  }

  // ----------------------------------------------------------
  // BUTTON
  // ----------------------------------------------------------

  if (nextStep === "button") {
    await db.updateBroadcastStatus(
      adminTelegramId,
      "waiting_button_title"
    );

    return respond("reply", ctx, 
      "🎮 *Send the Play button title*\n\n" +
      "Example:\n" +
      "`🎮 Play Now`\n\n" +
      "You can use any title you want.\n\n" +
      "❌ Send /cancel to cancel.",
      {
        parse_mode: "Markdown"
      }
    );
  }

  // ----------------------------------------------------------
  // COMPLETE
  // ----------------------------------------------------------

  if (nextStep === "complete") {
    await showBroadcastPreview(
      ctx,
      adminTelegramId
    );
  }
}


// ------------------------------------------------------------
// SHOW BROADCAST PREVIEW TO ADMIN
// ------------------------------------------------------------

async function showBroadcastPreview(
  ctx,
  adminTelegramId
) {
  const draft =
    await db.getBroadcastDraft(
      adminTelegramId
    );

  if (!draft) {
    return respond("reply", ctx, 
      "❌ Broadcast draft not found."
    );
  }

  if (
    !isBroadcastDraftComplete(draft)
  ) {
    return respond("reply", ctx, 
      "❌ Broadcast information is incomplete."
    );
  }

  const users =
    await db.getAllActiveUsers();

  const replyMarkup =
    getBroadcastKeyboard(
      draft,
      adminTelegramId
    );

  // ----------------------------------------------------------
  // SEND THE ACTUAL PREVIEW TO THE ADMIN
  // ----------------------------------------------------------

  if (
    draft.include_image === true
  ) {
    await respond("photo", 
      adminTelegramId,
      draft.image_url,
      {
        caption:
          draft.include_text === true
            ? draft.message
            : undefined,

        reply_markup:
          replyMarkup
      }
    );
  } else {
    await respond("send", 
      adminTelegramId,
      draft.message,
      {
        reply_markup:
          replyMarkup
      }
    );
  }

  // Amharic preview (only when the admin wrote one)
  if (draft.include_text === true && draft.message_am) {
    const amMarkup = getBroadcastKeyboard(draft, adminTelegramId, "am");
    await respond("send", 
      adminTelegramId,
      "🇪🇹 Amharic version (sent to users who chose Amharic):"
    );
    if (draft.include_image === true) {
      await respond("photo", adminTelegramId, draft.image_url, {
        caption: draft.message_am,
        reply_markup: amMarkup
      });
    } else {
      await respond("send", adminTelegramId, draft.message_am, {
        reply_markup: amMarkup
      });
    }
  }

  // ----------------------------------------------------------
  // CONFIRMATION MESSAGE
  // ----------------------------------------------------------

  await respond("reply", ctx, 
    `📢 *BROADCAST PREVIEW*\n\n` +
    `👥 Recipients: ${users.length}\n\n` +
    `🖼 Image: ${ draft.include_image ? "Yes" : "No"  }\n` +
    `📝 Text: ${  draft.include_text ? "Yes" : "No"  }\n` +
    `🇪🇹 Amharic text: ${ draft.include_text ? (draft.message_am ? "Yes" : "No (everyone gets English)") : "-" }\n` +
    `🎮 Play Button: ${ draft.include_button ? `Yes — "${draft.button_title}"` : "No" }\n\n` +
    `The message above is the exact content that will be broadcast.`,
    {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "✅ SEND TO ALL",
              callback_data: "broadcast_confirm"
            }
          ],
          [
            {
              text: "👤 SEND TO SPECIFIC PERSON",
              callback_data: "broadcast_specific"
            }
          ],
          [
            {
              text: "❌ CANCEL",
              callback_data:
                "broadcast_cancel"
            }
          ]
        ]
      }
    }
  );

  await db.updateBroadcastStatus(
    adminTelegramId,
    "preview"
  );
}
// ============================================================
// CALLBACK HELPER
// ============================================================
async function answerCallback(ctx, text = undefined) 
{
  try 
  {
    if (text) 
    {
      await ctx.answerCallbackQuery({text });
    } 
    else 
    {
      await ctx.answerCallbackQuery();
    }
  } 
  catch (err) 
  {
    console.log("Callback answer failed:", err.description || err.message);
  }
}

// ============================================================
// PHONE NORMALIZATION
// ============================================================

function normalizeEthiopianPhone(input) {
  let phone = String(input)
    .trim()
    .replace(/[\s\-()]/g, "");

  // 0912345678
  if (/^09\d{8}$/.test(phone)) {
    return "251" + phone.substring(1);
  }

  // 0712345678
  if (/^07\d{8}$/.test(phone)) {
    return "251" + phone.substring(1);
  }

  // 251912345678
  if (/^251[97]\d{8}$/.test(phone)) {
    return phone;
  }

  // +251912345678
  if (/^\+251[97]\d{8}$/.test(phone)) {
    return phone.substring(1);
  }

  return null;
}

// any country (wallet transfers): Ethiopian numbers as 251…, other countries as the full
// international number in digits (+44 7911 123456 -> 447911123456); same rule as db.js
function normalizeAnyPhone(input) {
  const et = normalizeEthiopianPhone(input);
  if (et) return et;

  let s = String(input || "").trim().replace(/[^\d+]/g, "");
  if (s.startsWith("+")) s = s.slice(1);
  else if (s.startsWith("00")) s = s.slice(2);
  s = s.replace(/\D/g, "");

  return /^[1-9]\d{7,14}$/.test(s) ? s : null;
}

// ============================================================
// PAYMENT ACCOUNT NUMBER NORMALIZATION
// ============================================================
//
// IMPORTANT:
// Only Mobile / ሞባይል payment types are normalized.
//
// Bank and other payment types keep the account number
// exactly as entered, except for trimming surrounding spaces.
// ============================================================

function normalizePaymentAccountNumber(accountNumber, paymentTypeName, paymentTypeAmharicName)
{
  const raw = String(accountNumber || "").trim();
  
  if (!raw) 
  {
    return null;
  }
  
  const typeName = String(paymentTypeName || "").trim().toLowerCase();
  const amharicTypeName = String(paymentTypeAmharicName || "").trim();
  const isMobile = typeName === "mobile" || amharicTypeName === "ሞባይል";

  // ----------------------------------------------------------
  // MOBILE ONLY
  // ----------------------------------------------------------

  if (isMobile) 
  {
    return normalizeEthiopianPhone(raw);
  }
  // ----------------------------------------------------------
  // NON-MOBILE
  // ----------------------------------------------------------
  //
  // Do NOT modify bank/account numbers.
  //
  return raw;
}

// ============================================================
// USER BUTTONS (Statistics, Home, Pause account)
// These MUST be registered at the top level. They used to sit inside showHome(), so they only
// existed after showHome had run once in a process (a button did nothing after a cold start).
// ============================================================

  // ============================================================
// USER STATISTICS
// ============================================================

// ============================================================
// CHANGE NAME: the player taps their name on the Statistics screen.
// The name there is a link to this bot "?start=chname" -> /start chname -> "Change your name?" Yes / No
// -> the player types the new name -> checked + saved -> confirmation, then the Statistics screen again.
// ============================================================
const NAME_CHANGE_PAYLOAD = "chname";
const NAME_CHANGE_TTL_MS = 10 * 60 * 1000;
const PLAYER_NAME_MIN = 2;
const PLAYER_NAME_MAX = 30;                 // same limit as names taken from Telegram (telegramDisplayName)
const STATS_NAME_TOKEN = "\u2063NAME\u2063";   // placeholder for the name inside stats_text, swapped for the link

function nameChangeLink(ctx) {
  const u = ctx.me && ctx.me.username;      // the bot that got this update (bot 1 or bot 2)
  return u ? `https://t.me/${u}?start=${NAME_CHANGE_PAYLOAD}` : null;
}

// returns { name } (cleaned) or { error: i18n key }. Not accepted: empty, numbers only, symbols only (no letter at all).
function checkPlayerName(raw) {
  const name = String(raw || "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2060-\u2064\ufeff]/g, "").replace(/\s+/g, " ").trim();
  if (!name) return { error: "name_err_empty" };
  if (/^[\p{N}\s]+$/u.test(name)) return { error: "name_err_digits" };
  if (!/\p{L}/u.test(name)) return { error: "name_err_special" };
  const len = [...name].length;
  if (len < PLAYER_NAME_MIN || len > PLAYER_NAME_MAX) return { error: "name_err_length" };
  return { name };
}

async function askNameChange(ctx, user, mode = "reply") {
  const lang = await getLang(ctx.from.id);
  return respond(mode, ctx, tr(lang, "name_change_ask", mdEsc(user.name || "—")), {
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: [[
      { text: tr(lang, "name_btn_yes"), callback_data: "us_name_yes" },
      { text: tr(lang, "name_btn_no"), callback_data: "us_name_no" }
    ]] }
  });
}

bot.callbackQuery("us_name_yes", async (ctx) => {
  await answerCallback(ctx);
  const telegramId = ctx.from.id;
  const user = await db.getUserByTelegramId(telegramId);
  if (!user) return respond("reply", ctx, await T(ctx, "start_first"));
  clearPendingState(telegramId);
  pendingNameChange.set(telegramId, Date.now() + NAME_CHANGE_TTL_MS);
  const lang = await getLang(telegramId);
  await respond("edit", ctx, tr(lang, "name_enter", PLAYER_NAME_MIN, PLAYER_NAME_MAX), {
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: [[{ text: tr(lang, "name_btn_cancel"), callback_data: "us_name_no" }]] }
  });
});

bot.callbackQuery("us_name_no", async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);
  await showUserStatistics(ctx);
});

// called first from the single message:text handler; true = the message was the new name (handled here)
async function nameChangeTextHook(ctx, telegramId, text) {
  const until = pendingNameChange.get(telegramId);
  if (!until) return false;
  if (Date.now() > until) { pendingNameChange.delete(telegramId); return false; }

  if (text.startsWith("/")) {               // a command ends the name change
    pendingNameChange.delete(telegramId);
    if (text.toLowerCase() !== "/cancel") return false;
    await respond("reply", ctx, await T(ctx, "name_cancelled"));
    await showUserStatistics(ctx, "reply");
    return true;
  }

  const check = checkPlayerName(text);
  if (check.error) {                        // keep waiting for a valid name
    pendingNameChange.set(telegramId, Date.now() + NAME_CHANGE_TTL_MS);
    await respond("reply", ctx, await T(ctx, check.error, PLAYER_NAME_MIN, PLAYER_NAME_MAX), { parse_mode: "Markdown" });
    return true;
  }

  const user = await db.getUserByTelegramId(telegramId);
  pendingNameChange.delete(telegramId);
  if (!user) return false;

  if (check.name === user.name) {
    await respond("reply", ctx, await T(ctx, "name_same", mdEsc(check.name)), { parse_mode: "Markdown" });
  } else {
    const updated = await db.updateUserName(telegramId, check.name);
    if (!updated) { await respond("reply", ctx, await T(ctx, "err_generic")); return true; }
    await respond("reply", ctx, await T(ctx, "name_changed", mdEsc(updated.name)), { parse_mode: "Markdown" });
  }
  await showUserStatistics(ctx, "reply");   // the screen again, with the new name
  return true;
}

// mode "edit" = replace the message a button was pressed on; "reply" = send a new message
async function showUserStatistics(ctx, mode = "edit") {

  const telegramId = ctx.from.id;

  const user =
    await db.getUserByTelegramId(telegramId);

  if (!user) {
    return respond("reply", ctx, 
      await T(ctx, "start_first")
    );
  }

  try {

    const stats =
      await db.getUserStatistics(telegramId);

    if (!stats) {
      return respond("reply", ctx, 
        await T(ctx, "stats_load_fail")
      );
    }

    let message =
      await T(ctx, "stats_text", {
        ...stats,
        // shown at the top of the screen (already Markdown-escaped)
        name: STATS_NAME_TOKEN,
        phone: mdEsc(displayAccountNumber(user.phone) || "—"),
        registered: user.created_at ? mdEsc(bnWhen(user.created_at)) : "—",
        active: user.is_active !== false,
        blocked: user.is_blocked === true
      });

    // the name is a link: tapping it asks "Do you want to change your name?" (see CHANGE NAME above)
    const nameLink = nameChangeLink(ctx);
    const linkText = String(user.name || "—").replace(/[_*`\[\]\\()]/g, " ").replace(/\s+/g, " ").trim() || "—";
    const nameMd = nameLink ? `[${linkText} ✏️](${nameLink})` : `*${mdEsc(user.name || "—")}*`;
    message = message.replace(`*${STATS_NAME_TOKEN}*`, nameMd).split(STATS_NAME_TOKEN).join(nameMd);

    await respond(mode, ctx, 
      message,
      {
        parse_mode: "Markdown",
        link_preview_options: { is_disabled: true },   // no "Telegram / Mesob Bingo" preview card for the name link
        reply_markup: {
          inline_keyboard: [
            [
              { text: await T(ctx, "stats_btn_dep"), callback_data: "us_dep_1" },
              { text: await T(ctx, "stats_btn_wd"), callback_data: "us_wd_1" }
            ],
            [
              { text: await T(ctx, "stats_btn_tr"), callback_data: "us_tr_1" },
              { text: await T(ctx, "stats_btn_bn"), callback_data: "us_bn_1" }
            ],
            [
              { text: await T(ctx, "stats_btn_gm"), callback_data: "us_gm_1" }
            ],
            [
              {
                text: await T(ctx, "btn_refresh"),
                callback_data: "user_statistics"
              }
            ],
            [
              {
                text: await T(ctx, "btn_home"),
                callback_data: "user_home"
              }
            ]
          ]
        }
      }
    );

  } catch (err) {

    console.error(
      "User statistics error:",
      err
    );

    await respond("reply", ctx, 
      await T(ctx, "stats_fail")
    );
  }
}


// ============================================================
// STATISTICS: money history (deposits / withdrawals / transfers / bonuses)
// 10 rows per page with Previous / Next. Opened from the Statistics screen.
// ============================================================
const HIST_PAGE_SIZE = 10;

function htmlEsc(t) {
  return String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function histMoney(n) {
  return Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function histIcon(status) {
  switch (String(status || "").toLowerCase()) {
    case "completed": case "approved": return "✅";
    case "pending": case "processing": return "⏳";
    case "rejected": case "failed": case "cancelled": return "❌";
    case "reversed": return "↩️";
    case "active": return "🎁";
    case "expired": case "forfeited": return "⌛";
    default: return "▫️";
  }
}

function histStatus(lang, st) {
  const k = "hist_status_" + String(st || "").toLowerCase();
  return I18N[k] ? tr(lang, k) : String(st || "");
}

function histMethod(r, lang) {
  const name = (lang === "am" ? (r.method_name || r.method_name_en) : (r.method_name_en || r.method_name)) || "—";
  return `${r.method_emoji || "💳"} ${htmlEsc(name)}`;
}

const HIST_KINDS = {
  dep: {
    titleKey: "hist_dep_title",
    emptyKey: "hist_dep_empty",
    load: (tid, p) => db.getUserDepositHistory(tid, p, HIST_PAGE_SIZE),
    row: (r, n, lang) =>
      `<b>${n}.</b> ${histIcon(r.status)} <b>${r.amount == null ? "—" : histMoney(r.amount)} ETB</b> · ${histMethod(r, lang)}\n` +
      `      🧾 <code>${htmlEsc(r.reference || "—")}</code> · ${htmlEsc(r.when_text)}` +
      (String(r.status) === "rejected" && r.rejection_reason ? `\n      ↳ ${htmlEsc(r.rejection_reason)}` : "")
  },
  wd: {
    titleKey: "hist_wd_title",
    emptyKey: "hist_wd_empty",
    load: (tid, p) => db.getUserWithdrawalHistory(tid, p, HIST_PAGE_SIZE),
    row: (r, n, lang) =>
      `<b>${n}.</b> ${histIcon(r.status)} <b>${histMoney(r.amount)} ETB</b> · ${histMethod(r, lang)}\n` +
      `      📱 <code>${htmlEsc(displayAccountNumber(r.account_number) || "—")}</code> · ${htmlEsc(r.when_text)}` +
      (String(r.status) === "rejected" && r.rejection_reason ? `\n      ↳ ${htmlEsc(r.rejection_reason)}` : "")
  },
  tr: {
    titleKey: "hist_tr_title",
    emptyKey: "hist_tr_empty",
    load: (tid, p) => db.getUserTransferHistory(tid, p, HIST_PAGE_SIZE),
    row: (r, n, lang) =>
      `<b>${n}.</b> ${r.sent ? tr(lang, "hist_sent") : tr(lang, "hist_received")} <b>${histMoney(r.amount)} ETB</b> · ${r.wallet_type === "main" ? tr(lang, "hist_main") : tr(lang, "hist_play")}` +
      (String(r.status) !== "completed" ? ` ${histIcon(r.status)}` : "") + `\n` +
      `      👤 ${htmlEsc(r.other_name || "—")} · 📱 <code>${htmlEsc(displayAccountNumber(r.other_phone) || "—")}</code> · ${htmlEsc(r.when_text)}`
  },
  // the player's own games (same query as admin Manage User > Game details): totals on top, 10 games per page
  gm: {
    titleKey: "hist_gm_title",
    emptyKey: "hist_gm_empty",
    load: async (tid, p) => {
      const u = await db.getUserByTelegramId(tid);
      if (!u) return { rows: [], total: 0, page: 1, pages: 1, pageSize: HIST_PAGE_SIZE, summary: { played: 0, wins: 0, staked: 0, won: 0 } };
      return db.getAdminUserGames(u.id, p, HIST_PAGE_SIZE);
    },
    head: (h, lang) => tr(lang, "hist_gm_summary", {
      played: h.summary.played, wins: h.summary.wins, lost: Math.max(0, h.summary.played - h.summary.wins),
      staked: histMoney(h.summary.staked), won: histMoney(h.summary.won)
    }) + "\n\n",
    row: (r, n, lang) => {
      const cards = Number(r.cards) || 0;
      const icon = { won: "🏆", lost: "❌", refunded: "↩️", playing: "⏳" }[r.result] || "▫️";
      return `<b>${n}.</b> ${icon} ${tr(lang, "hist_gm_" + (["won", "lost", "refunded", "playing"].includes(r.result) ? r.result : "playing"))}` +
        (r.result === "won" ? ` <b>+${histMoney(r.amount_won)} ETB</b>` : "") + `\n` +
        `      🎯 ${tr(lang, "hist_gm_stake")} <b>${histMoney(r.stake_amount)} ETB</b>` +
        (cards > 1 ? ` × ${cards} ${tr(lang, "hist_gm_cards")} = <b>${histMoney(r.amount_paid)} ETB</b>` : "") + `\n` +
        `      🕒 ${htmlEsc(r.when_text || "—")}` + (r.game_code ? ` · <code>${htmlEsc(r.game_code)}</code>` : "");
    }
  },
  bn: {
    titleKey: "hist_bn_title",
    emptyKey: "hist_bn_empty",
    load: (tid, p) => db.getUserBonusHistory(tid, p, HIST_PAGE_SIZE),
    row: (r, n, lang) =>
      `<b>${n}.</b> ${histIcon(r.status)} <b>${histMoney(r.awarded_amount)} ETB</b> · ${htmlEsc(r.campaign_name || tr(lang, "hist_bonus_word"))}\n` +
      `      ${htmlEsc(histStatus(lang, r.status))} · ${tr(lang, "hist_left")} <b>${histMoney(r.remaining_amount)}</b>` +
      (Number(r.wagering_requirement) > 0
        ? ` · ${tr(lang, "hist_wagered")} ${histMoney(r.wagering_progress)}/${histMoney(r.wagering_requirement)}`
        : "") +
      `\n      🕒 ${htmlEsc(r.when_text)}` + (r.expires_text ? ` → ⏳ ${htmlEsc(r.expires_text)}` : "")
  }
};

async function showHistory(ctx, kind, page) {
  const cfg = HIST_KINDS[kind];
  const telegramId = ctx.from.id;
  const lang = await getLang(telegramId);
  try {
    const h = await cfg.load(telegramId, page);
    const lines = h.rows.map((r, i) => cfg.row(r, (h.page - 1) * h.pageSize + i + 1, lang));

    // bonuses: show progress of running "play N games" promotions on the first page
    let extra = "";
    if (kind === "bn" && h.page === 1) {
      try {
        const u = await db.getUserByTelegramId(telegramId);
        const prog = u ? await db.getGameBonusProgress(u.id) : [];
        const win = { daily: tr(lang, "hist_win_daily"), weekly: tr(lang, "hist_win_weekly"), monthly: tr(lang, "hist_win_monthly") };
        extra = prog.map((p) => {
          const done = Number(p.awards_in_window) >= Number(p.max_awards_per_window);
          return `🎯 ${htmlEsc(p.campaign_name)}: ` + (done
            ? `${tr(lang, "hist_done")} ${win[p.window_type] || ""} ✅`
            : `<b>${p.games_counted}/${p.games_required}</b> ${tr(lang, "hist_games")} ${win[p.window_type] || ""}`);
        }).join("\n");
        if (extra) extra += "\n\n";
      } catch (_) { /* game_bonus.sql not installed yet */ }
    }

    const text =
      `<b>${tr(lang, cfg.titleKey)}</b>` + (h.total ? ` — ${h.total} ${tr(lang, "hist_total")} · ${tr(lang, "hist_page")} ${h.page}/${h.pages}` : "") + `\n\n` +
      (cfg.head ? cfg.head(h, lang) : "") +
      extra +
      (lines.length ? lines.join("\n\n") : tr(lang, cfg.emptyKey));

    const nav = [];
    if (h.page > 1) nav.push({ text: tr(lang, "btn_prev"), callback_data: `us_${kind}_${h.page - 1}` });
    if (h.pages > 1) nav.push({ text: `${h.page}/${h.pages}`, callback_data: "us_noop" });
    if (h.page < h.pages) nav.push({ text: tr(lang, "btn_next"), callback_data: `us_${kind}_${h.page + 1}` });

    const keyboard = [];
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: tr(lang, "btn_refresh"), callback_data: `us_${kind}_${h.page}` }]);
    keyboard.push([
      { text: tr(lang, "btn_stats"), callback_data: "user_statistics" },
      { text: tr(lang, "btn_home"), callback_data: "user_home" }
    ]);

    try {
      await respond("edit", ctx, text, { parse_mode: "HTML", reply_markup: { inline_keyboard: keyboard } });
    } catch (err) {
      if (!/message is not modified/i.test(String(err?.message))) throw err;
    }
  } catch (err) {
    console.error("History error:", kind, err);
    await respond("reply", ctx, tr(lang, "hist_fail"));
  }
}

bot.callbackQuery(/^us_(dep|wd|tr|bn|gm)_(\d+)$/, async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);
  const user = await db.getUserByTelegramId(ctx.from.id);
  if (!user) return respond("reply", ctx, await T(ctx, "start_first"));
  await showHistory(ctx, ctx.match[1], Number(ctx.match[2]));
});

bot.callbackQuery("us_noop", async (ctx) => {
  await answerCallback(ctx);
});

// ============================================================
// STATISTICS CALLBACK
// ============================================================

bot.callbackQuery(
  "user_statistics",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    await showUserStatistics(ctx);

  }
);
// ============================================================
// USER HOME BUTTON
// ============================================================

// Home button in any sub menu: the sub menu message is REPLACED by the home screen
// (deleted, then the home screen is sent), so old menus do not pile up in the chat.
// Telegram does not let a bot delete a message older than 48 h: then it is shortened to "🏠 Home" instead.
async function removeMenuMessage(ctx) {
  try { await ctx.deleteMessage(); }
  catch (_) { await respond("edit", ctx, "🏠 Home").catch(() => {}); }
}

bot.callbackQuery("user_home", async (ctx) => {
  try {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    const user = await db.getUserByTelegramId(ctx.from.id);

    if (!user) {
      return await respond("reply", ctx, 
        await T(ctx, "start_first")
      );
    }

    await removeMenuMessage(ctx);
    await showHome(ctx, user);

  } catch (err) {
    console.error("User home button error:", err);

    await respond("reply", ctx, 
      await T(ctx, "home_fail")
    );
  }
});
// ============================================================
// LANGUAGE
// ============================================================
// Language screen: one button per language (2 per row), the current one marked with ✅
function languageButtons(current) {
  const btns = SHOWN_LANGS.map((code) => ({ text: (code === current ? "✅ " : "") + LANG_NAMES[code], callback_data: "user_lang_" + code }));
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  return rows;
}

bot.callbackQuery("user_lang", async (ctx) => {
  await answerCallback(ctx);
  try {
    const lang = await getLang(ctx.from.id);
    await respond("edit", ctx, tr(lang, "lang_title"), {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          ...languageButtons(lang),
          [{ text: tr(lang, "btn_home"), callback_data: "user_home" }]
        ]
      }
    });
  } catch (err) {
    console.error("Language screen error:", err);
  }
});

bot.callbackQuery(/^user_lang_(en|am|om|ti|so|aa)$/, async (ctx) => {
  const lang = ctx.match[1];
  try {
    const ok = await db.setUserLanguage(ctx.from.id, lang);
    if (!ok) throw new Error("not saved");
    langCache.set(ctx.from.id, { l: lang, t: Date.now() });
    await ctx.answerCallbackQuery({ text: tr(lang, "lang_saved") });
    const user = await db.getUserByTelegramId(ctx.from.id);
    if (user) await showHome(ctx, user);
  } catch (err) {
    console.error("Set language error:", err.message);
    try { await ctx.answerCallbackQuery({ text: tr(await getLang(ctx.from.id), "lang_error"), show_alert: true }); } catch (_) {}
  }
});

  // ============================================================
// DELETE ACCOUNT
// ============================================================

bot.callbackQuery(
  "user_delete",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    const lang = await getLang(ctx.from.id);
    await respond("edit", ctx, 
      tr(lang, "pause_confirm"),
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: tr(lang, "yes"),
                callback_data: "user_confirm_delete"
              },
              {
                text: tr(lang, "no"),
                callback_data: "user_cancel_delete"
              }
            ]
          ]
        }
      }
    );

  }
);
  bot.callbackQuery(
  "user_cancel_delete",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);
    
  const user = await db.getUserByTelegramId(ctx.from.id);

    if (!user) {
      return respond("edit", ctx, 
        await T(ctx, "not_found")
      );
    }

    await respond("edit", ctx, 
      await T(ctx, "pause_cancelled")
    );

    await showHome(
      ctx,
      user
    );

  }
);
  bot.callbackQuery(
  "user_confirm_delete",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    try {

      const lang = await getLang(ctx.from.id);
      const result =
        await db.deactivateUser(ctx.from.id);


      if (!result) {

        return await respond("edit", ctx, 
          tr(lang, "not_found")
        );

      }

      await respond("edit", ctx, 
        tr(lang, "pause_done"),
        {
          parse_mode: "Markdown"
        }
      );

    } catch (err) {

      console.error(
        "Pause account error:",
        err
      );

      await respond("edit", ctx, 
        tr(await getLang(ctx.from.id).catch(() => null), "pause_fail")
      );

    }

  }
);

// ============================================================
// HOME MENU
// ============================================================

async function showHome(ctx, user, opts = {}) 
{
  const telegramId = ctx.from.id;  
  const lang = await getLang(telegramId);
  const canPlay = user && user.is_active === true && user.is_blocked !== true;
  const keyboard = [];
  if (user && user.is_active === true && user.is_blocked !== true) 
  {
    
     keyboard.push([{ text: tr(lang, "btn_play"), web_app: { url: gameUrl(telegramId, lang) }}]);
  }
  keyboard.push([{ text: tr(lang, "btn_balance"), callback_data: "user_balance"}, { text: tr(lang, "btn_stats"), callback_data: "user_statistics"},],
                [{ text: tr(lang, "btn_deposit"), callback_data: "user_deposit"}, { text: tr(lang, "btn_withdraw"), callback_data: "user_withdraw"}],
                [{ text: tr(lang, "btn_transfer"), callback_data: "user_transfer"}, { text: tr(lang, "btn_language"), callback_data: "user_lang"}],
                [{ text: tr(lang, "btn_support"), callback_data: "user_support"}, { text: tr(lang, "btn_pause"), callback_data: "user_delete"}]);




  // ----------------------------------------------------------
  // ADMIN BUTTONS
  // ----------------------------------------------------------
  //
  // IMPORTANT:
  // Admin status comes from users.is_admin.
  // There is NO hard-coded ADMIN_ID.
  //
  // The `user` object comes from the database.
  // We also verify active/non-banned admin status here.
  // ----------------------------------------------------------
let admin = null;

try {
    admin = await getCurrentAdmin(ctx);
} catch (err) {
    console.error(
        "Home admin check error:",
        err
    );
}

// Main admin = everything
if (admin && admin.admin_role === "main") {
      keyboard.push([
        {
            text: "👤 Manage User",
            callback_data: "admin_manage_user"
        },
        {
            text: "⚙️ Money Controls",
            callback_data: "fr_s"
        },
        {
            text: "👑 Manage Admins",
            callback_data: "admin_manage_admins"
          }
    ]);

        keyboard.push([
        {
            text: "⏳ Pending",
            callback_data: "admin_pending"
        },
        {
            text: "📏 Rules",
            callback_data: "admin_rl"
        },
        {
            text: "📢 Broadcast",
            callback_data: "admin_broadcast"
        }
    ]);
    keyboard.push([
      {
        text:
          "💳 Accounts",
    
        callback_data:
          "admin_accounts"
      },
    
      {
        text:
          "📊 Statistics",
    
        callback_data:
          "admin_statistics_menu"
      },

      {
        text:
          "🎁 Bonuses",

        callback_data:
          "admin_bn"
      }
    ]);
    keyboard.push([{ text: "🧾 Receipt lookup", callback_data: "admin_rcpt" }]);
    keyboard.push([{ text: "📊 Open dashboard", web_app: { url: `${GAME_URL.replace(/\/+$/, "")}/admin.html` } }]);

}

// Statistics admin = Statistics menu (read-only screens; every handler there checks the "statistics" permission) + dashboard
else if (admin && admin.admin_role === "statistics") {
    keyboard.push([{ text: "📊 Statistics", callback_data: "admin_statistics_menu" }]);
    keyboard.push([{ text: "📊 Open dashboard", web_app: { url: `${GAME_URL.replace(/\/+$/, "")}/admin.html` } }]);
}

// Broadcast admin = broadcast only
else if (
    admin &&
    admin.admin_role === "broadcast"
) {

    keyboard.push([
        {
            text: "📢 Broadcast",
            callback_data: "admin_broadcast"
        }
    ]);
}

// Withdrawal admin = withdrawal only
else if (
    admin &&
    admin.admin_role === "withdrawal"
) {

    keyboard.push([
        {
            text: "⏳ Pending",
            callback_data: "admin_withdrawals"
        }
    ]);
}

// Deposit admin = pending deposits only
else if (
    admin &&
    admin.admin_role === "deposit"
) {

    keyboard.push([
        {
            text: "⏳ Pending",
            callback_data: "admin_pending"
        }
    ]);
}

  const homeText = tr(lang, "home_text", user.name);
  const homeExtra = {
    parse_mode: "Markdown",
    reply_markup: { inline_keyboard: keyboard }
  };

  // Home screen: the welcome picture with the same text as its caption.
  // If the picture cannot be sent for any reason the plain text message is sent instead, so the menu never goes missing.
  const welcomeSource = welcomeFileId || WELCOME_IMAGE_URL || (WELCOME_IMAGE_BUFFER ? new InputFile(WELCOME_IMAGE_BUFFER, "welcome.jpg") : null);
  if (opts.photo !== false && welcomeSource) {   // every home screen (the Home button in any menu, /start, language change ...) carries the picture
    try {
      const sent = await ctx.replyWithPhoto(welcomeSource, { caption: homeText, ...homeExtra });
      const ph = sent && sent.photo && sent.photo[sent.photo.length - 1];
      if (ph && ph.file_id) welcomeFileId = ph.file_id;
      return;
    } catch (e) {
      console.warn("welcome picture not sent, sending text only:", tgErrorText(e));
      welcomeFileId = null;
    }
  }

  await respond("reply", ctx, homeText, homeExtra);

}



// ============================================================
// ADMIN ROLE MANAGEMENT
// MAIN ADMIN ONLY
// ============================================================

bot.callbackQuery(
  "admin_manage_admins",
  async (ctx) => {
    try {
      await ctx.answerCallbackQuery();

      const admin =
        await db.getAdminByTelegramId(ctx.from.id);

      if (
        !admin ||
        admin.admin_role !== "main"
      ) {
        return denyAccess(ctx);
      }

      pendingAdminRoleSearch.set(
        ctx.from.id,
        {
          step: "waiting_phone"
        }
      );

      await respond("edit", ctx, 
        `👑 *Manage Admins*\n\n` +
        `Send the user's phone number.\n\n` +
        `Example:\n` +
        `\`0912345678\`\n` +
        `or\n` +
        `\`+251912345678\``,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "❌ Cancel",
                  callback_data:
                    "admin_manage_admins_cancel"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {
      console.error(
        "Admin role management error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Something went wrong."
      );
    }
  }
);
// ============================================================
// ADMIN MANAGE USER
// ============================================================

// ============================================================
// ADMIN: BONUS MANAGEMENT (bonus_admin.sql) — main admin only
//   list / detail / add (wizard) / edit / activate / deactivate /
//   duplicate / delete / history.
//   All rules are enforced by the database functions; this is only the front door.
//   Wizard state lives in the database (bonus_admin_sessions) because
//   serverless instances don't share memory.
// ============================================================
const bnHint = new Set(); // admins who (probably) have an open session in THIS instance

function bnFmt(n) {
  const x = Number(n);
  return Number.isFinite(x) ? x.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "0";
}

function bnWhen(ts) {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("en-GB", {
      timeZone: "Africa/Addis_Ababa", day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false
    });
  } catch (_) { return String(ts); }
}

const BN_STATE = {
  live: "🟢 Live", inactive: "⚪ Inactive", scheduled: "🕒 Scheduled", ended: "⛔ Ended"
};
const BN_KIND = { welcome: "Welcome (first deposit)", deposit: "Deposit", reload: "Reload (later deposits)", loyalty: "Loyalty" };

function bnIsGame(c) { return Boolean(c && c.game); }

function bnKindLabel(c) { return bnIsGame(c) ? "Play N games" : (BN_KIND[c.bonus_type] || c.bonus_type); }

function bnReward(c) {
  const cap = c.max_bonus_amount != null ? ` (max ${bnFmt(c.max_bonus_amount)} ETB)` : "";
  if (bnIsGame(c)) return `${bnFmt(c.percentage)}% of the cash stakes in those games${cap}`;
  if (c.percentage != null) return `${bnFmt(c.percentage)}% of the deposit${cap}`;
  if (c.amount != null) return `${bnFmt(c.amount)} ETB fixed`;
  return "—";
}

function bnShort(c) {
  const v = c.percentage != null ? `${bnFmt(c.percentage)}%` : c.amount != null ? `${bnFmt(c.amount)} ETB` : "";
  const icon = { live: "🟢", inactive: "⚪", scheduled: "🕒", ended: "⛔" }[c.state] || "⚪";
  const g = bnIsGame(c) ? "🎮" : "💰";
  return `${icon}${g} ${String(c.name).slice(0, 28)} · ${v}`;
}

function bnDetail(c, note) {
  const s = c.stats || {};
  const lines = [];
  lines.push(`🎁 <b>${htmlEsc(c.name)}</b>`);
  lines.push(`<code>${htmlEsc(c.code)}</code>`);
  lines.push("");
  lines.push(`Status: <b>${BN_STATE[c.state] || c.state}</b>${c.state === "inactive" ? " (nobody gets it)" : ""}`);
  lines.push(`Type: ${htmlEsc(bnKindLabel(c))}`);
  lines.push(`Reward: <b>${htmlEsc(bnReward(c))}</b>`);
  if (bnIsGame(c)) {
    const g = c.game;
    lines.push(`Rule: play <b>${g.games_required}</b> games ${g.window_type}` +
      ` · games need ≥ ${g.min_players} players` +
      (Number(g.min_stake_amount) > 0 ? ` · stake ≥ ${bnFmt(g.min_stake_amount)} ETB` : "") +
      ` · up to ${g.max_awards_per_window}× per ${g.window_type.replace("ly", "").replace("dai", "day")}`);
  } else if (c.min_deposit_amount != null) {
    lines.push(`Minimum deposit: ${bnFmt(c.min_deposit_amount)} ETB`);
  }
  lines.push(`Wagering: ${Number(c.wagering_multiplier) > 0 ? `${bnFmt(c.wagering_multiplier)}× before it can become cash` : "none"}`);
  lines.push(`Valid for: ${c.validity_hours ? `${c.validity_hours} h (${bnFmt(c.validity_hours / 24)} days)` : "no expiry"}`);
  lines.push(`Cash-out: ${c.conversion_type === "none" ? "play-only (can't convert)" : `${bnFmt(c.conversion_percentage)}% of what is left converts`}`);
  lines.push(`Runs: ${bnWhen(c.starts_at)} → ${c.ends_at ? bnWhen(c.ends_at) : "no end"}`);
  lines.push(`Priority ${c.priority} · ${c.stackable ? "stackable" : "not stackable"}`);
  lines.push("");
  lines.push(`📈 Given <b>${s.awards || 0}</b>× to <b>${s.users || 0}</b> players · total <b>${bnFmt(s.total)} ETB</b>` +
    ` · last 7 days ${bnFmt(s.last_7d)} ETB · still open ${s.active || 0}`);
  if (c.state === "inactive" && !(s.awards > 0)) lines.push("\n<i>Draft – press Activate when you are ready.</i>");
  if (bnIsGame(c)) lines.push("<i>Game bonuses count only games played after the bonus was activated.</i>");
  if (note) lines.push("\n" + note);
  return lines.join("\n");
}

function bnDetailKb(c) {
  const on = c.is_active;
  return {
    inline_keyboard: [
      [
        { text: on ? "⏸ Deactivate" : "▶️ Activate", callback_data: `admin_bn_t_${c.id}` },
        { text: "✏️ Edit", callback_data: `admin_bn_e_${c.id}` }
      ],
      [
        { text: "📋 Duplicate", callback_data: `admin_bn_c_${c.id}` },
        { text: "📜 History", callback_data: `admin_bn_h_${c.id}` },
        { text: "🗑 Delete", callback_data: `admin_bn_x_${c.id}` }
      ],
      [{ text: "↩️ All bonuses", callback_data: "admin_bn" }]
    ]
  };
}

// edit or reply, whichever is possible
async function bnShow(ctx, text, kb) {
  const opts = { parse_mode: "HTML", reply_markup: kb, link_preview_options: { is_disabled: true } };
  if (ctx.callbackQuery) {
    try { return await respond("edit", ctx, text, opts); }
    catch (err) {
      if (/message is not modified/i.test(err.message || "")) return;
    }
  }
  return respond("reply", ctx, text, opts);
}

async function bnAdmin(ctx) {
  const admin = await frAdminOnly(ctx);
  if (!admin) await denyAccess(ctx);
  return admin;
}

async function bnFail(ctx, err, back) {
  const kb = back ? { inline_keyboard: [[{ text: "↩️ Back", callback_data: back }]] } : undefined;
  const code = err && err.bonusAdmin;
  let msg;
  if (code === "NOT_INSTALLED") msg = "⚠️ Bonus management is not installed yet. Run bonus_admin.sql in the database first.";
  else if (code && code.startsWith("INVALID:")) msg = "❌ " + code.replace("INVALID: ", "");
  else if (code === "CAMPAIGN_NOT_FOUND") msg = "❌ That bonus no longer exists.";
  else if (code && code.startsWith("HAS_AWARDS:")) {
    msg = `🔒 This bonus has already been given ${code.split(":")[1]} time(s), so it can't be deleted (the history must stay).\nUse <b>Deactivate</b> instead – players who already have it keep it.`;
  } else {
    console.error("bonus admin error:", err);
    msg = "❌ Something went wrong.";
  }
  try { await bnShow(ctx, msg, kb); } catch (_) { try { await respond("reply", ctx, msg, { parse_mode: "HTML" }); } catch (__) {} }
}

// ---------------- list ----------------
const BN_FILTERS = [["all", "All"], ["on", "Active"], ["off", "Off"], ["game", "Games"], ["dep", "Deposit"]];
const BN_FILTER_SQL = { all: "all", on: "active", off: "inactive", game: "game", dep: "deposit" };

async function bnList(ctx, admin, filter = "all", page = 0) {
  const f = BN_FILTER_SQL[filter] ? filter : "all";
  const r = await db.adminListBonusCampaigns(admin.id, BN_FILTER_SQL[f], page, 6);
  const sm = r.summary || {};
  const pages = Math.max(1, Math.ceil(r.total / r.page_size));
  const text =
    `🎁 <b>Bonuses</b>\n\n` +
    `${sm.active || 0} active of ${sm.campaigns || 0} · given in the last 7 days: <b>${bnFmt(sm.awarded_7d)} ETB</b>` +
    ` · all time: ${bnFmt(sm.awarded_total)} ETB\n\n` +
    (r.rows.length ? `Tap a bonus to manage it.   (page ${r.page + 1}/${pages})` : "No bonuses here yet.");
  const kb = [];
  kb.push(BN_FILTERS.map(([k, label]) => ({
    text: (k === f ? "• " : "") + label, callback_data: `admin_bn_l_${k}_0`
  })));
  for (const c of r.rows) {
    if (c.code === GIFT_CODE) continue;   // internal "send bonus to a phone" campaign – managed by its own screen
    kb.push([{ text: bnShort(c), callback_data: `admin_bn_v_${c.id}` }]);
  }
  if (pages > 1) {
    const nav = [];
    if (r.page > 0) nav.push({ text: "⬅️ Prev", callback_data: `admin_bn_l_${f}_${r.page - 1}` });
    if (r.page < pages - 1) nav.push({ text: "Next ➡️", callback_data: `admin_bn_l_${f}_${r.page + 1}` });
    kb.push(nav);
  }
  kb.push([{ text: "📱 Send bonus to a phone number", callback_data: "admin_bn_g" }]);
  kb.push([{ text: "➕ New bonus", callback_data: "admin_bn_n" }]);
  kb.push([{ text: "🏠 Home", callback_data: "admin_home" }]);
  await bnShow(ctx, text, { inline_keyboard: kb });
}

async function bnShowCampaign(ctx, admin, id, note) {
  const c = await db.adminGetBonusCampaign(admin.id, id);
  await bnShow(ctx, bnDetail(c, note), bnDetailKb(c));
}

// ---------------- field definitions (shared by the wizard and by edit) ----------------
function bnNum(o = {}) {
  return (t) => {
    const s = String(t).trim().replace(/,/g, "");
    if (o.nullable && (s === "-" || s.toLowerCase() === "none")) return { value: null };
    if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: "Send a number, for example 50." };
    const n = Number(s);
    if (o.int && !Number.isInteger(n)) return { error: "Send a whole number." };
    if (o.min != null && n < o.min) return { error: `The minimum is ${o.min}.` };
    if (o.max != null && n > o.max) return { error: `The maximum is ${o.max}.` };
    return { value: n };
  };
}

function bnDate(t) {
  const s = String(t).trim();
  if (s === "-" || s.toLowerCase() === "none") return { value: null };
  let m = /^\+(\d{1,3})d$/i.exec(s);
  if (m) return { value: new Date(Date.now() + Number(m[1]) * 86400000).toISOString() };
  m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(s);
  if (!m) return { error: "Use 2026-12-31 or 2026-12-31 18:00 (Ethiopia time), or +7d for 7 days from now, or - to clear." };
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${String(m[4] || "0").padStart(2, "0")}:${m[5] || "00"}:00+03:00`);
  if (isNaN(d.getTime())) return { error: "That date is not valid." };
  return { value: d.toISOString() };
}

// key = column to patch; skip = value used by the "Skip" button in the wizard (absent = required)
const BN_F = {
  name: {
    key: "name", prompt: () => "✏️ Send the bonus <b>name</b> (players see it).",
    parse: (t) => { const s = String(t).trim(); return s.length < 2 || s.length > 100 ? { error: "The name must be 2–100 characters." } : { value: s }; }
  },
  mode: {
    choice: [["p", "📊 Percentage"], ["f", "💵 Fixed amount"]],
    prompt: () => "How is the bonus calculated?"
  },
  value: {
    prompt: (a, kind) => kind === "g"
      ? "📊 What <b>percentage of the player's cash stakes</b> in those games is given back as bonus?\n50 = half, 100 = full."
      : a.mode === "f" ? "💵 Send the <b>fixed bonus amount</b> in ETB."
      : "📊 Send the <b>percentage of the deposit</b> given as bonus (e.g. 50).",
    parse: (t, a, kind) => kind !== "g" && a.mode === "f" ? bnNum({ min: 1 })(t) : bnNum({ min: 0.01, max: 100 })(t)
  },
  cap: {
    key: "max_bonus_amount", skip: null,
    prompt: () => "🔝 <b>Maximum bonus</b> per award in ETB? Send a number, or - for no limit.",
    parse: bnNum({ nullable: true, min: 1 })
  },
  mindep: {
    key: "min_deposit_amount", skip: null,
    prompt: () => "⬇️ <b>Minimum deposit</b> to qualify (ETB)? Send a number, or - for none.",
    parse: bnNum({ nullable: true, min: 1 })
  },
  wager: {
    key: "wagering_multiplier", skip: 1,
    prompt: () => "🔁 <b>Wagering</b>: how many times must the bonus be played before it can become cash?\n0 = none, 1 = once (recommended), 3 = three times.",
    parse: bnNum({ min: 0, max: 100 })
  },
  validity: {
    key: "validity_hours", skip: 168,
    prompt: () => "⏳ <b>Validity</b> in hours after it is given (168 = 7 days, 720 = 30 days). Send - for no expiry.",
    parse: bnNum({ nullable: true, int: true, min: 1, max: 8760 })
  },
  games: {
    key: "games_required", skip: 10,
    prompt: () => "🎮 How many <b>games</b> must the player play in the period?",
    parse: bnNum({ int: true, min: 1, max: 1000 })
  },
  window: {
    key: "window_type", skip: "weekly",
    choice: [["daily", "📅 Daily"], ["weekly", "🗓 Weekly"], ["monthly", "📆 Monthly"]],
    prompt: () => "Counting period? (Ethiopia time – a week starts Monday)"
  },
  players: {
    key: "min_players", skip: 5,
    prompt: () => "👥 <b>Minimum players</b> in a game for it to count (at least 2; 5+ recommended – it stops farming in tiny games).",
    parse: bnNum({ int: true, min: 2, max: 1000 })
  },
  maxaw: {
    key: "max_awards_per_window", skip: 1,
    prompt: () => "🏆 How many times can one player win this bonus <b>per period</b>?",
    parse: bnNum({ int: true, min: 1, max: 100 })
  },
  minstake: {
    key: "min_stake_amount", skip: 0,
    prompt: () => "🎟 <b>Minimum game stake</b> (ETB) for a game to count. 0 = any stake.",
    parse: bnNum({ min: 0 })
  },
  starts: {
    key: "starts_at", skip: null,
    prompt: () => "🟢 <b>Start</b> date/time (Ethiopia time).\nExamples: <code>2026-12-31 18:00</code>, <code>+2d</code>, or - to start as soon as activated.",
    parse: bnDate
  },
  ends: {
    key: "ends_at", skip: null,
    prompt: () => "🔴 <b>End</b> date/time (Ethiopia time).\nExamples: <code>2026-12-31 23:59</code>, <code>+30d</code>, or - for no end.",
    parse: bnDate
  },
  priority: {
    key: "priority", skip: 0,
    prompt: () => "🔢 <b>Priority</b> (0–100). Higher wins when several non-stackable bonuses match.",
    parse: bnNum({ int: true, min: 0, max: 100 })
  },
  stack: {
    key: "stackable", skip: false,
    choice: [["1", "✅ Stackable"], ["0", "🚫 Not stackable"]],
    prompt: () => "Can this bonus be combined with other bonuses on the same deposit?"
  },
  conv: {
    choice: [["full", "💱 Convert what's left to cash"], ["none", "🎮 Play-only (never converts)"]],
    prompt: () => "After the wagering is done, what happens to the remaining bonus?"
  }
};

const BN_STEPS_NEW = {
  d: ["name", "mode", "value", "cap", "mindep", "wager", "validity"],
  w: ["name", "mode", "value", "cap", "mindep", "wager", "validity"],
  r: ["name", "mode", "value", "cap", "mindep", "wager", "validity"],
  g: ["name", "value", "cap", "games", "window", "players", "wager", "validity"]
};
const BN_KIND_NAME = { d: "deposit", w: "welcome", r: "reload", g: "games" };
const BN_KIND_TITLE = {
  d: "💰 Deposit bonus", w: "👋 Welcome bonus (first deposit)", r: "🔄 Reload bonus (later deposits)", g: "🎮 Play N games bonus"
};

function bnApplicable(step, a) {
  if (step === "cap") return a.mode !== "f";
  return true;
}

function bnNextStep(steps, current, a) {
  let i = steps.indexOf(current) + 1;
  while (i < steps.length && !bnApplicable(steps[i], a)) i++;
  return i < steps.length ? steps[i] : null;
}

function bnFirstStep(steps, a) {
  let i = 0;
  while (i < steps.length && !bnApplicable(steps[i], a)) i++;
  return steps[i] || null;
}

async function bnSave(adminId, flow, step, data) {
  bnHint.add(adminId);
  await db.setBonusAdminSession(adminId, flow, step, data, 15);
}

async function bnPrompt(ctx, flow, step, data) {
  const def = BN_F[step];
  const kind = data.kind;
  const a = data.a || {};
  const kb = [];
  if (def.choice) {
    kb.push(def.choice.map(([v, label]) => ({ text: label, callback_data: `admin_bn_wc_${step}_${v}` })));
  }
  if (flow === "new" && "skip" in def) {
    const dv = def.skip === null ? "none" : def.skip === false ? "no" : String(def.skip);
    kb.push([{ text: `⏭ Skip (${dv})`, callback_data: `admin_bn_ws_${step}` }]);
  }
  kb.push([{ text: "❌ Cancel", callback_data: "admin_bn_wx" }]);
  const stepNo = flow === "new" ? `<i>Step ${data.steps.indexOf(step) + 1}/${data.steps.length}</i>\n` : "";
  await respond("reply", ctx, `${stepNo}${def.prompt(a, kind)}`, { parse_mode: "HTML", reply_markup: { inline_keyboard: kb } });
}

function bnPatchFrom(data) {
  const a = data.a || {};
  const p = {};
  for (const step of data.steps) {
    if (!(step in a)) continue;
    const def = BN_F[step];
    if (step === "value") p[data.kind === "g" || a.mode !== "f" ? "percentage" : "amount"] = a.value;
    else if (step === "conv") {
      if (a.conv === "none") p.conversion_type = "none";
      else { p.conversion_type = "percentage"; p.conversion_percentage = 100; }
    } else if (step === "stack") p.stackable = a.stack === "1" || a.stack === true;
    else if (def.key) p[def.key] = a[step];
  }
  return p;
}

function bnSummaryText(data) {
  const a = data.a;
  const g = data.kind === "g";
  const L = [`🆕 <b>${htmlEsc(BN_KIND_TITLE[data.kind])}</b> – please check:`, ""];
  L.push(`Name: <b>${htmlEsc(a.name)}</b>`);
  L.push(`Reward: <b>${g || a.mode !== "f" ? bnFmt(a.value) + "%" + (g ? " of cash stakes" : " of the deposit") : bnFmt(a.value) + " ETB fixed"}</b>` +
    (a.cap != null && a.mode !== "f" ? ` (max ${bnFmt(a.cap)} ETB)` : ""));
  if (g) L.push(`Rule: ${a.games} games ${a.window} · ≥ ${a.players} players per game`);
  else if (a.mindep != null) L.push(`Minimum deposit: ${bnFmt(a.mindep)} ETB`);
  L.push(`Wagering: ${Number(a.wager) > 0 ? bnFmt(a.wager) + "×" : "none"} · valid ${a.validity ? a.validity + " h" : "no expiry"}`);
  L.push("");
  L.push("It will be created <b>inactive</b> – nothing changes for players until you press Activate.");
  return L.join("\n");
}

// one answer (text or button) for the current step; returns nothing
async function bnApplyAnswer(ctx, sess, rawValue, fromButton) {
  const adminId = sess.admin_user_id;
  const data = sess.data;
  const step = sess.step;
  const def = BN_F[step];
  if (step !== "confirm" && !def) { await db.clearBonusAdminSession(adminId); return respond("reply", ctx, "This form expired. Open Bonuses again."); }
  data.a = data.a || {};
  if (step === "confirm") return respond("reply", ctx, "Please press Create or Cancel on the summary above.");

  let value;
  if (def.choice) {
    if (!fromButton) return respond("reply", ctx, "Please tap one of the buttons above.");
    value = rawValue;
  } else {
    const r = def.parse(rawValue, data.a, data.kind);
    if (r.error) return respond("reply", ctx, "❌ " + r.error + "\nTry again, or press Cancel.");
    value = r.value;
  }
  data.a[step] = step === "stack" ? value : value;
  if (step === "mode") data.a.mode = value;

  const next = bnNextStep(data.steps, step, data.a);
  if (next) {
    await bnSave(adminId, sess.flow, next, data);
    return bnPrompt(ctx, sess.flow, next, data);
  }

  // finished
  if (sess.flow === "new") {
    await bnSave(adminId, "new", "confirm", data);
    return respond("reply", ctx, bnSummaryText(data), {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Create (inactive draft)", callback_data: "admin_bn_wy" }],
          [{ text: "❌ Cancel", callback_data: "admin_bn_wx" }]
        ]
      }
    });
  }
  // edit
  const patch = bnPatchFrom(data);
  await db.clearBonusAdminSession(adminId);
  bnHint.delete(adminId);
  try {
    const c = await db.adminUpdateBonusCampaign(adminId, data.id, patch);
    const warn = c.state === "live" ? "✅ Saved.\n<i>Bonuses already given keep their old terms; the change applies to new awards.</i>" : "✅ Saved.";
    await respond("reply", ctx, bnDetail(c, warn), { parse_mode: "HTML", reply_markup: bnDetailKb(c) });
  } catch (err) {
    await bnFail(ctx, err, `admin_bn_e_${data.id}`);
  }
}

// text hook – called first from the single message:text handler
async function bnTextHook(ctx, telegramId, text) {
  const sess = await db.getBonusAdminSession(telegramId);
  if (!sess || sess.flow === "rule_edit") return false;      // rule_edit belongs to the rule manager (rlTextHook)
  bnHint.add(sess.admin_user_id);
  if (text.startsWith("/")) {
    await db.clearBonusAdminSession(sess.admin_user_id);
    bnHint.delete(sess.admin_user_id);
    if (/^\/cancel\b/i.test(text)) { await respond("reply", ctx, "❌ Cancelled."); return true; }
    return false; // any other command: drop the form, let the command run
  }
  if (sess.flow === "gift") { await giftText(ctx, sess, text); return true; }
  await bnApplyAnswer(ctx, sess, text, false);
  return true;
}

// ---------------- send a bonus to one player by phone number ----------------
// Bonuses → "📱 Send bonus to a phone number": phone → amount → Amharic message → English message → confirm.
// The player must be registered, active and not blocked. The money goes to the player's Bonus wallet through
// admin_send_bonus() (admin_send_bonus.sql), which writes financial_transactions + user_bonuses + ledger + wallet
// in one database transaction; the form's request id makes it pay once even if Send is pressed twice.
const GIFT_CODE = "ADMIN_GIFT";
const GIFT_MAX = 100000;
const GIFT_MSG_MAX = 1000;
const GIFT_STEPS = ["phone", "amount", "am", "en"];
const GIFT_NOTE = {
  am: (amt) => `🎁 <b>${amt} ብር ቦነስ ተሰጥቶዎታል!</b>\nወደ ቦነስ ዋሌትዎ ገብቷል።`,
  en: (amt) => `🎁 <b>You received a ${amt} ETB bonus!</b>\nIt has been added to your Bonus wallet.`,
  om: (amt) => `🎁 <b>Boonasii ${amt} ETB argattaniittu!</b>\nHerrega Boonasii keessanitti dabalameera.`,
  ti: (amt) => `🎁 <b>${amt} ብር ቦነስ ተዋሂቡኩም!</b>\nናብ ናይ ቦነስ ሕሳብኩም ተወሲኹ ኣሎ።`,
  so: (amt) => `🎁 <b>Waxaad heshay gunno ${amt} ETB ah!</b>\nWaxaa lagu daray Jeebkaaga Gunnada.`,
  aa: (amt) => `🎁 <b>${amt} ETB boonas geyteh!</b>\nKu Boonas Wallet ad osissime.`
};

function giftStepNo(step) { return `<i>Step ${GIFT_STEPS.indexOf(step) + 1}/${GIFT_STEPS.length}</i>\n`; }

function giftPromptText(step, a) {
  const who = a.name ? `👤 <b>${htmlEsc(a.name)}</b> · 📱 <code>${htmlEsc(displayAccountNumber(a.phone))}</code>\n` : "";
  const amt = a.amount != null ? `💵 <b>${bnFmt(a.amount)} ETB</b>\n` : "";
  if (step === "phone") return giftStepNo(step) + "📱 Send the player's <b>phone number</b> (for example 0911223344).";
  if (step === "amount") return giftStepNo(step) + who + `\n💵 How much bonus (ETB)? Send any amount, for example 50.`;
  if (step === "am") return giftStepNo(step) + who + amt + `\n🇪🇹 Send the message in <b>Amharic</b> for the player, or press Skip.`;
  return giftStepNo(step) + who + amt + `\n🇬🇧 Send the message in <b>English</b> for the player, or press Skip.`;
}

function giftPromptKb(step) {
  const kb = [];
  if (step === "am" || step === "en") kb.push([{ text: "⏭ Skip (no message)", callback_data: `admin_bn_gs_${step}` }]);
  kb.push([{ text: "❌ Cancel", callback_data: "admin_bn_wx" }]);
  return { inline_keyboard: kb };
}

async function giftStart(ctx, admin) {
  await db.clearBonusAdminSession(admin.id);
  const data = { rid: `${admin.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, a: {} };
  await bnSave(admin.id, "gift", "phone", data);
  await bnShow(ctx, "📱 <b>Send bonus to a phone number</b>\n\nThe player must be registered, active and not blocked.\n" +
    "The bonus goes to the player's Bonus wallet. Send /cancel any time.\n\n" + giftPromptText("phone", data.a), giftPromptKb("phone"));
}

// why this account can't get a bonus ("" = it can)
function giftUserProblems(u) {
  const p = [];
  if (!u.is_active) p.push("⛔ This account is <b>not active</b> (deactivated).");
  if (u.is_blocked) p.push("🚫 This account is <b>blocked</b>.");
  return p.join("\n");
}

// one answer for the current step (text = null means the Skip button)
async function giftText(ctx, sess, text) {
  const adminId = sess.admin_user_id;
  const data = sess.data || {};
  data.a = data.a || {};
  const a = data.a;
  const step = sess.step;
  const again = (msg) => respond("reply", ctx, msg + "\nTry again, or press Cancel.", { parse_mode: "HTML", reply_markup: giftPromptKb(step) });
  const next = async (nextStep) => {
    await bnSave(adminId, "gift", nextStep, data);
    return respond("reply", ctx, giftPromptText(nextStep, a), { parse_mode: "HTML", reply_markup: giftPromptKb(nextStep) });
  };
  try {
    if (step === "confirm") return respond("reply", ctx, "Please press Send or Cancel on the summary above.");

    if (step === "phone") {
      if (text == null) return;
      const digits = String(text).replace(/\D/g, "");
      if (!/^\+?[\d\s\-()]+$/.test(String(text).trim()) || digits.length < 9 || digits.length > 15) {
        return again("❌ That is not a phone number. Send it like 0911223344.");
      }
      const u = await db.getUserByPhoneAnyStatus(text);
      if (!u) return again(`❌ No player is registered with <code>${htmlEsc(text)}</code>.`);
      const problems = giftUserProblems(u);
      if (problems) {
        return again(`👤 <b>${htmlEsc(u.name || "—")}</b> · ID ${u.id} · 📱 <code>${htmlEsc(displayAccountNumber(u.phone))}</code>\n\n` +
          problems + "\nA bonus can't be sent to this account.");
      }
      Object.assign(a, { userId: u.id, name: u.name, phone: u.phone });
      return next("amount");
    }

    if (step === "amount") {
      if (text == null) return;
      const r = bnNum({ min: 0.01, max: GIFT_MAX })(text);
      if (r.error) return again("❌ " + r.error);
      a.amount = r.value;
      return next("am");
    }

    if (step === "am" || step === "en") {
      let msg = null;
      if (text != null) {
        msg = String(text).trim();
        if (msg === "-" || /^none$/i.test(msg)) msg = null;
        else if (msg.length > GIFT_MSG_MAX) return again(`❌ The message is too long (${msg.length} characters, at most ${GIFT_MSG_MAX}).`);
      }
      a[step] = msg;
      if (step === "am") return next("en");

      // summary
      await bnSave(adminId, "gift", "confirm", data);
      const L = [
        "📱 <b>Send bonus – please check</b>", "",
        `👤 Player: <b>${htmlEsc(a.name || "—")}</b> · ID ${a.userId}`,
        `📱 Phone: <code>${htmlEsc(displayAccountNumber(a.phone))}</code>`,
        `💵 Bonus: <b>${bnFmt(a.amount)} ETB</b> → Bonus wallet`, "",
        `🇪🇹 Amharic message: ${a.am ? "\n" + htmlEsc(a.am) : "<i>none</i>"}`,
        `🇬🇧 English message: ${a.en ? "\n" + htmlEsc(a.en) : "<i>none</i>"}`
      ];
      return respond("reply", ctx, L.join("\n"), {
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [
          [{ text: `✅ Send ${bnFmt(a.amount)} ETB`, callback_data: "admin_bn_gy" }],
          [{ text: "❌ Cancel", callback_data: "admin_bn_wx" }]
        ] }
      });
    }
    await db.clearBonusAdminSession(adminId);
    return respond("reply", ctx, "This form expired. Open Bonuses again.");
  } catch (err) {
    console.error("gift bonus form error:", err);
    return respond("reply", ctx, "❌ Something went wrong. Try again, or press Cancel.", { reply_markup: giftPromptKb(step) });
  }
}

async function giftSend(ctx, admin) {
  const sess = await db.getBonusAdminSession(ctx.from.id);
  if (!sess || sess.flow !== "gift" || sess.step !== "confirm") return respond("reply", ctx, "This form expired. Open Bonuses again.");
  const data = sess.data;
  const a = data.a || {};
  const doneKb = { inline_keyboard: [
    [{ text: "📱 Send another bonus", callback_data: "admin_bn_g" }],
    [{ text: "↩️ All bonuses", callback_data: "admin_bn" }, { text: "🏠 Home", callback_data: "admin_home" }]
  ] };
  // drop the Send button at once so a second tap does nothing (the request id also blocks a double payment)
  try { await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } }); } catch (_) {}

  let r;
  try {
    r = await db.adminSendBonus(admin.id, a.userId, a.amount, a.am, a.en, data.rid);
  } catch (err) {
    const code = err && err.bonusAdmin;
    let msg;
    if (code === "GIFT_USER: not_registered") msg = "❌ This player is no longer registered.";
    else if (code === "GIFT_USER: blocked") msg = "🚫 This account is <b>blocked</b> – the bonus was not sent.";
    else if (code === "GIFT_USER: inactive") msg = "⛔ This account is <b>not active</b> – the bonus was not sent.";
    else if (code === "NOT_INSTALLED") msg = "⚠️ Sending bonuses by phone is not installed yet. Run admin_send_bonus.sql in the database first.";
    else if (code && code.startsWith("INVALID:")) msg = "❌ " + code.replace("INVALID: ", "");
    else if (code) msg = "❌ " + htmlEsc(code);
    else { console.error("admin send bonus error:", err); msg = "❌ Something went wrong – the bonus was not sent."; }
    await db.clearBonusAdminSession(admin.id); bnHint.delete(admin.id);
    return respond("reply", ctx, msg, { parse_mode: "HTML", reply_markup: doneKb });
  }
  await db.clearBonusAdminSession(admin.id); bnHint.delete(admin.id);

  const amt = bnFmt(r.amount);
  if (r.duplicate) {
    return respond("reply", ctx, `ℹ️ This bonus (${amt} ETB to ${htmlEsc(r.name || "")}) was already sent.`, { parse_mode: "HTML", reply_markup: doneKb });
  }
  console.log(`[admin gift] admin ${admin.id} sent ${r.amount} ETB bonus to user ${r.user_id} (bonus ${r.bonus_id}, tx ${r.transaction_id})`);

  // tell the player: the standard line in their language + the admin's message(s) that were written
  const lang = normLang(r.language);
  const parts = [(GIFT_NOTE[lang] || GIFT_NOTE.en)(amt)];
  if (a.am) parts.push(htmlEsc(a.am));
  if (a.en) parts.push(htmlEsc(a.en));
  let delivered = true;
  try { await respond("send", r.telegram_id, parts.join("\n\n"), { parse_mode: "HTML" }); }
  catch (e) { delivered = false; console.warn("gift bonus: message to player not delivered:", tgErrorText(e)); }

  const L = [
    `✅ <b>Sent ${amt} ETB bonus</b>`, "",
    `👤 ${htmlEsc(r.name || "—")} · ID ${r.user_id} · 📱 <code>${htmlEsc(displayAccountNumber(r.phone))}</code>`,
    `🎁 Player's Bonus wallet now: <b>${bnFmt(r.bonus_balance)} ETB</b>`,
    delivered
      ? `💬 Message delivered${a.am || a.en ? "" : " (standard notice only)"}.`
      : "⚠️ The bonus was added, but Telegram did not deliver the message (the player may have blocked the bot)."
  ];
  return respond("reply", ctx, L.join("\n"), { parse_mode: "HTML", reply_markup: doneKb });
}

// ---------------- the single callback router ----------------
bot.callbackQuery(/^admin_bn(?:_.*)?$/, async (ctx) => {
  let admin = null;
  try {
    await ctx.answerCallbackQuery();
    admin = await bnAdmin(ctx);
    if (!admin) return;
    const parts = ctx.callbackQuery.data.split("_").slice(2); // after "admin","bn"
    const act = parts[0] || "";
    const id = /^\d+$/.test(parts[1] || "") ? Number(parts[1]) : null;

    switch (act) {
      case "": {
        await db.clearBonusAdminSession(admin.id); bnHint.delete(admin.id);
        return await bnList(ctx, admin, "all", 0);
      }
      case "l": return await bnList(ctx, admin, parts[1] || "all", Number(parts[2]) || 0);
      case "v": return await bnShowCampaign(ctx, admin, id);

      case "t": { // toggle
        const c = await db.adminGetBonusCampaign(admin.id, id);
        if (c.is_active) {
          const r = await db.adminSetBonusCampaignActive(admin.id, id, false);
          return await bnShow(ctx, bnDetail(r, "⏸ Deactivated. Bonuses players already hold stay as they are."), bnDetailKb(r));
        }
        return await bnShow(ctx,
          `▶️ <b>Go live?</b>\n\n${bnDetail(c)}\n\nPlayers will start receiving this bonus immediately.`,
          { inline_keyboard: [[{ text: "✅ Yes, activate", callback_data: `admin_bn_ty_${id}` }], [{ text: "↩️ Back", callback_data: `admin_bn_v_${id}` }]] });
      }
      case "ty": {
        const r = await db.adminSetBonusCampaignActive(admin.id, id, true);
        return await bnShow(ctx, bnDetail(r, "▶️ Activated."), bnDetailKb(r));
      }

      case "c": { // duplicate
        const r = await db.adminDuplicateBonusCampaign(admin.id, id);
        return await bnShow(ctx, bnDetail(r, "📋 Copy created as an inactive draft."), bnDetailKb(r));
      }

      case "x": { // delete confirm
        const c = await db.adminGetBonusCampaign(admin.id, id);
        if (c.stats && c.stats.awards > 0) {
          return await bnShow(ctx,
            `🔒 <b>${htmlEsc(c.name)}</b> has been given ${c.stats.awards} time(s), so it can't be deleted – the history must stay.\n\nDeactivate it instead.`,
            { inline_keyboard: [[{ text: c.is_active ? "⏸ Deactivate" : "↩️ Back", callback_data: c.is_active ? `admin_bn_t_${id}` : `admin_bn_v_${id}` }]] });
        }
        return await bnShow(ctx,
          `🗑 <b>Delete "${htmlEsc(c.name)}"?</b>\n\nIt was never given to anyone. This cannot be undone.`,
          { inline_keyboard: [[{ text: "🗑 Yes, delete", callback_data: `admin_bn_xy_${id}` }], [{ text: "↩️ Back", callback_data: `admin_bn_v_${id}` }]] });
      }
      case "xy": {
        const r = await db.adminDeleteBonusCampaign(admin.id, id);
        await bnShow(ctx, `🗑 Deleted <b>${htmlEsc(r.name)}</b>.`, { inline_keyboard: [[{ text: "↩️ All bonuses", callback_data: "admin_bn" }]] });
        return;
      }

      case "h": { // history
        const c = await db.adminGetBonusCampaign(admin.id, id);
        const log = await db.adminBonusCampaignLog(admin.id, id, 8);
        const ACT = { create: "created", update: "edited", activate: "activated", deactivate: "deactivated", duplicate: "copied", delete: "deleted" };
        const lines = (log || []).map((l) => {
          const keys = l.patch ? Object.keys(l.patch).join(", ") : "";
          return `• ${bnWhen(l.at)} – ${ACT[l.action] || l.action}${keys ? ` (${htmlEsc(keys)})` : ""} by ${htmlEsc(l.admin)}`;
        });
        return await bnShow(ctx, `📜 <b>${htmlEsc(c.name)}</b> – changes\n\n${lines.join("\n") || "No changes recorded."}`,
          { inline_keyboard: [[{ text: "↩️ Back", callback_data: `admin_bn_v_${id}` }]] });
      }

      case "e": { // edit menu
        const c = await db.adminGetBonusCampaign(admin.id, id);
        const g = bnIsGame(c);
        const b = (t, f) => ({ text: t, callback_data: `admin_bn_ef_${id}_${f}` });
        const rows = [[b("✏️ Name", "name"), b("💰 Reward", "reward")]];
        const row2 = [];
        if (c.percentage != null) row2.push(b("🔝 Max bonus", "cap"));
        if (!g) row2.push(b("⬇️ Min deposit", "mindep"));
        if (row2.length) rows.push(row2);
        if (g) {
          rows.push([b("🎮 Games needed", "games"), b("🗓 Period", "window")]);
          rows.push([b("👥 Min players", "players"), b("🏆 Awards/period", "maxaw")]);
          rows.push([b("🎟 Min stake", "minstake")]);
        }
        rows.push([b("🔁 Wagering", "wager"), b("⏳ Validity", "validity")]);
        rows.push([b("🟢 Start", "starts"), b("🔴 End", "ends")]);
        rows.push([b("💱 Cash-out", "conv"), b("🔢 Priority", "priority")]);
        if (!g) rows.push([b("🔗 Stackable", "stack")]);
        rows.push([{ text: "↩️ Back", callback_data: `admin_bn_v_${id}` }]);
        return await bnShow(ctx, `✏️ <b>Edit "${htmlEsc(c.name)}"</b>\n\nWhat do you want to change?`, { inline_keyboard: rows });
      }
      case "ef": {
        const field = parts[2];
        const c = await db.adminGetBonusCampaign(admin.id, id);
        const g = bnIsGame(c);
        const steps = field === "reward" ? (g ? ["value"] : ["mode", "value"]) : [field];
        if (!steps.every((s) => BN_F[s])) return respond("reply", ctx, "❌ Unknown field.");
        const data = { id, steps, kind: g ? "g" : "d", a: { mode: c.percentage != null ? "p" : "f" } };
        const first = steps[0];
        await bnSave(admin.id, "edit", first, data);
        return await bnPrompt(ctx, "edit", first, data);
      }

      case "n": { // new – choose the template
        await db.clearBonusAdminSession(admin.id); bnHint.delete(admin.id);
        return await bnShow(ctx, "➕ <b>New bonus</b>\n\nWhat kind of bonus?\n<i>It is created inactive – you decide when it goes live.</i>", {
          inline_keyboard: [
            [{ text: BN_KIND_TITLE.w, callback_data: "admin_bn_nt_w" }],
            [{ text: BN_KIND_TITLE.d, callback_data: "admin_bn_nt_d" }],
            [{ text: BN_KIND_TITLE.r, callback_data: "admin_bn_nt_r" }],
            [{ text: BN_KIND_TITLE.g, callback_data: "admin_bn_nt_g" }],
            [{ text: "↩️ Back", callback_data: "admin_bn" }]
          ]
        });
      }
      case "nt": {
        const k = parts[1];
        if (!BN_STEPS_NEW[k]) return;
        const data = { kind: k, steps: BN_STEPS_NEW[k], a: {} };
        const first = bnFirstStep(data.steps, data.a);
        await bnSave(admin.id, "new", first, data);
        await bnShow(ctx, `${htmlEsc(BN_KIND_TITLE[k])}\n\nI will ask a few questions. Send /cancel any time.`, undefined);
        return await bnPrompt(ctx, "new", first, data);
      }

      case "wc": case "ws": { // choice / skip for the current step
        const sess = await db.getBonusAdminSession(ctx.from.id);
        const step = parts[1];
        if (!sess || sess.step !== step) return respond("reply", ctx, "This form expired. Open Bonuses again.");
        const def = BN_F[step];
        if (act === "ws") {
          if (!("skip" in def) || sess.flow !== "new") return;
          return await bnApplyAnswer(ctx, sess, def.skip === null ? "-" : String(def.skip), true);
        }
        return await bnApplyAnswer(ctx, sess, parts.slice(2).join("_"), true);
      }
      case "wy": { // create
        const sess = await db.getBonusAdminSession(ctx.from.id);
        if (!sess || sess.flow !== "new" || sess.step !== "confirm") return respond("reply", ctx, "This form expired. Open Bonuses again.");
        const data = sess.data;
        const a = data.a;
        const payload = { kind: BN_KIND_NAME[data.kind], name: a.name };
        Object.assign(payload, bnPatchFrom(data));
        payload.name = a.name;
        await db.clearBonusAdminSession(admin.id); bnHint.delete(admin.id);
        const c = await db.adminCreateBonusCampaign(admin.id, payload);
        return await bnShow(ctx, bnDetail(c, "✅ Created as an <b>inactive draft</b>. Press Activate to go live."), bnDetailKb(c));
      }
      case "g": return await giftStart(ctx, admin);              // send bonus to a phone number
      case "gs": {                                                // Skip (no message in that language)
        const sess = await db.getBonusAdminSession(ctx.from.id);
        if (!sess || sess.flow !== "gift" || sess.step !== parts[1]) return respond("reply", ctx, "This form expired. Open Bonuses again.");
        return await giftText(ctx, sess, null);
      }
      case "gy": return await giftSend(ctx, admin);               // confirm
      case "wx": {
        await db.clearBonusAdminSession(admin.id); bnHint.delete(admin.id);
        return await bnShow(ctx, "❌ Cancelled.", { inline_keyboard: [[{ text: "↩️ All bonuses", callback_data: "admin_bn" }]] });
      }
      default: return;
    }
  } catch (err) {
    await bnFail(ctx, err, "admin_bn");
  }
});

// ============================================================
// ADMIN: MONEY RESTRICTIONS (main admin only)
// ============================================================
bot.callbackQuery(/^fr_u_(\d+)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    const admin = await frAdminOnly(ctx);
    if (!admin) return denyAccess(ctx);
    const userId = Number(ctx.match[1]);
    const status = await db.getFinancialStatus(userId);
    if (!status?.target) return respond("reply", ctx, "❌ User not found.");
    if (status.target.is_admin) return respond("reply", ctx, "⚠️ Admin accounts cannot be restricted.");
    const v = frUserScreen(status, userId);
    await respond("edit", ctx, v.text, { parse_mode: "Markdown", reply_markup: v.reply_markup });
  } catch (err) {
    console.error("fr_u error:", err);
    await respond("reply", ctx, "❌ Something went wrong.");
  }
});

async function frApplyUser(ctx, userId, action, blocked) {
  const admin = await frAdminOnly(ctx);
  if (!admin) return denyAccess(ctx);
  const result = await db.setUserFinancialRestriction(admin.id, userId, action, blocked, null);
  const v = frUserScreen(result.status, userId);
  try {
    await respond("edit", ctx, v.text, { parse_mode: "Markdown", reply_markup: v.reply_markup });
  } catch (_) { /* the screen was already identical */ }
  if (result.changed && result.changed.length) {
    await frNotifyUser(result.target_telegram_id, result.changed, blocked);
  }
}

// switch one feature
bot.callbackQuery(/^fr_ut_(\d+)_(d|w|tm|tp)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    const userId = Number(ctx.match[1]);
    const code = ctx.match[2];
    const status = await db.getFinancialStatus(userId);
    const nowBlocked = status?.user?.[FR_FEATURES[code].key + "_blocked"] === true;
    await frApplyUser(ctx, userId, FR_ACTION_BY_CODE[code], !nowBlocked);
  } catch (err) {
    console.error("fr_ut error:", err);
    await respond("reply", ctx, "❌ " + (err.message || "Something went wrong."));
  }
});

// block / allow a group (all transfers, or everything)
bot.callbackQuery(/^fr_ux_(\d+)_(t|a)_(0|1)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    await frApplyUser(ctx, Number(ctx.match[1]), FR_ACTION_BY_CODE[ctx.match[2]], ctx.match[3] === "1");
  } catch (err) {
    console.error("fr_ux error:", err);
    await respond("reply", ctx, "❌ " + (err.message || "Something went wrong."));
  }
});

// ---- system-wide ----
async function showFrSystem(ctx) {
  const [status, alerts] = await Promise.all([db.getFinancialStatus(null), getAdminAlertSettingsSafe()]);
  const v = frSystemScreen(status, alerts);
  try {
    await respond("edit", ctx, v.text, { parse_mode: "Markdown", reply_markup: v.reply_markup });
  } catch (_) { /* the screen was already identical */ }
}

bot.callbackQuery("fr_s", async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    if (!(await frAdminOnly(ctx))) return denyAccess(ctx);
    await showFrSystem(ctx);
  } catch (err) {
    console.error("fr_s error:", err);
    await respond("reply", ctx, "❌ Something went wrong.");
  }
});

// pausing asks for a confirmation; resuming does not
bot.callbackQuery(/^fr_st_(d|w|tm|tp|t|a)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    const admin = await frAdminOnly(ctx);
    if (!admin) return denyAccess(ctx);
    const code = ctx.match[1];
    // a single feature that is already paused is simply resumed
    if (FR_FEATURES[code]) {
      const status = await db.getFinancialStatus(null);
      if (status?.system?.[FR_FEATURES[code].key]?.enabled === false) {
        await db.setSystemFinancialFlag(admin.id, FR_ACTION_BY_CODE[code], true, null);
        return showFrSystem(ctx);
      }
    }
    const what = code === "a" ? "ALL money features (deposit, withdraw, transfers)"
      : code === "t" ? "ALL transfers"
      : FR_FEATURES[code].en;
    await respond("edit", ctx, 
      `⚠️ *Pause ${what} for EVERY user?*\n\nNobody will be able to use it until you resume it.`,
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [{ text: "✅ Yes, pause it", callback_data: `fr_sy_${code}` }],
            [{ text: "↩️ Cancel", callback_data: "fr_s" }]
          ]
        }
      }
    );
  } catch (err) {
    console.error("fr_st error:", err);
    await respond("reply", ctx, "❌ Something went wrong.");
  }
});

bot.callbackQuery(/^fr_sy_(d|w|tm|tp|t|a)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    const admin = await frAdminOnly(ctx);
    if (!admin) return denyAccess(ctx);
    await db.setSystemFinancialFlag(admin.id, FR_ACTION_BY_CODE[ctx.match[1]], false, null);
    await showFrSystem(ctx);
  } catch (err) {
    console.error("fr_sy error:", err);
    await respond("reply", ctx, "❌ " + (err.message || "Something went wrong."));
  }
});

bot.callbackQuery(/^fr_sr_(t|a)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    const admin = await frAdminOnly(ctx);
    if (!admin) return denyAccess(ctx);
    await db.setSystemFinancialFlag(admin.id, FR_ACTION_BY_CODE[ctx.match[1]], true, null);
    await showFrSystem(ctx);
  } catch (err) {
    console.error("fr_sr error:", err);
    await respond("reply", ctx, "❌ " + (err.message || "Something went wrong."));
  }
});

// 🔔 admin alerts on/off (main admin): dep / wd on the Money Controls screen, new on the Statistics menu
bot.callbackQuery(/^admin_alert_(dep|wd|new)$/, async (ctx) => {
  try {
    const admin = await frAdminOnly(ctx);
    if (!admin) return denyAccess(ctx);
    const key = ADMIN_ALERT_BY_CODE[ctx.match[1]];
    const current = await db.getAdminAlertSettings();
    const r = await db.setAdminAlertSetting(key, current[key] !== true, admin.telegram_id);
    if (!r.success) return ctx.answerCallbackQuery({ text: `❌ ${r.message}`, show_alert: true }).catch(() => {});
    const on = r.settings[key] === true;
    console.log(`[alerts] ${admin.name || admin.telegram_id} turned ${key} alerts ${on ? "ON" : "OFF"}`);
    await ctx.answerCallbackQuery({ text: `${ADMIN_ALERT_LABEL[key]}: ${on ? "ON" : "OFF"}` }).catch(() => {});
    if (key === "new_user") await showAdminStatisticsMenu(ctx, admin);
    else await showFrSystem(ctx);
  } catch (err) {
    console.error("admin_alert error:", err);
    await ctx.answerCallbackQuery({ text: "❌ Could not save the alert setting.", show_alert: true }).catch(() => {});
  }
});

// ------------------------------------------------------------
// Manage User: the user card (with money summary) and the deposit / withdrawal history pages
// ------------------------------------------------------------
const ADM_HIST_PAGE = 5;
const admEtb = (n) => Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const ADM_STATUS_ICON = {
  completed: "✅", approved: "✅", pending: "⏳", processing: "⏳",
  rejected: "❌", failed: "❌", cancelled: "🚫", reversed: "↩️",
  active: "🟢", expired: "⌛", forfeited: "❌"
};
const admStatus = (s) => `${ADM_STATUS_ICON[s] || "•"} ${s || "—"}`;

// "5 min ago", "3 h ago", "2 days ago"
function admAgo(ts) {
  const min = Math.max(0, Math.floor((Date.now() - new Date(ts).getTime()) / 60000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? "" : "s"} ago`;
}

async function adminUserCard(user) {
  let m = null;
  try { m = await db.getAdminUserMoneySummary(user.id); }
  catch (e) { console.error("getAdminUserMoneySummary:", e.message); }
  let stakes = null;
  try { stakes = await db.getAdminUserGamesByStake(user.id); }
  catch (e) { console.error("getAdminUserGamesByStake:", e.message); }
  let act = null;
  try { act = await db.getAdminUserLastActivity(user.id); }
  catch (e) { console.error("getAdminUserLastActivity:", e.message); }
  let last = null;
  try { last = await db.getAdminUserLastMoney(user.id); }
  catch (e) { console.error("getAdminUserLastMoney:", e.message); }

  let text =
    `👤 *USER FOUND*\n\n` +
    `👤 Name: *${mdEsc(user.name || "Unknown")}*\n` +
    `📱 Phone: \`${displayAccountNumber(user.phone) || "Not available"}\`\n` +
    `🔗 Username: ${user.telegram_username ? mdEsc("@" + user.telegram_username) : "none"}\n` +
    `📅 Registered: ${user.created_at ? `*${bnWhen(user.created_at)}* (${admAgo(user.created_at)})` : "not available"}\n` +
    `🔐 Blocked: ${user.is_blocked ? "🚫 Yes" : "✅ No"}\n` +
    `📌 Status: ${user.is_active ? "🟢 Active" : "⚪ Inactive"}\n` +
    `🕒 Last online: ${act ? (act.last ? `*${bnWhen(act.last)}* (${admAgo(act.last)})` : "never") : "not available"}`;

  if (m) {
    text +=
      `\n\n💰 *Wallets*\n` +
      `🏦 Main wallet: *${admEtb(m.mainBalance)}* ETB\n` +
      `🎮 Play wallet: *${admEtb(m.playBalance)}* ETB\n` +
      `🎁 Bonus wallet: *${admEtb(m.bonusBalance)}* ETB\n\n` +
      `📊 *History*\n` +
      `📥 Deposits: *${m.depositCount}* time(s) · ${admEtb(m.depositTotal)} ETB` +
      (m.depositPending || m.depositRejected
        ? ` (${[m.depositPending ? `+${m.depositPending} waiting` : "", m.depositRejected ? `${m.depositRejected} rejected` : ""].filter(Boolean).join(", ")})`
        : "") + `\n` +
      `📤 Withdrawals: *${m.withdrawCount}* time(s) · ${admEtb(m.withdrawTotal)} ETB` +
      (m.withdrawPending ? ` (+${m.withdrawPending} waiting)` : "") + `\n` +
      `🎁 Bonuses received: *${m.bonusReceivedCount}* time(s) · ${admEtb(m.bonusTotal)} ETB`;
  } else {
    text += `\n\n⚠️ Money summary is not available right now.`;
  }

  if (last) {
    const ld = last.lastDeposit, lw = last.lastWithdrawal, lb = last.lastBonus;
    text +=
      `\n\n🧾 *Last transactions*\n` +
      `📥 Last deposit: ` +
      (ld ? `*${ld.amount == null ? "—" : admEtb(ld.amount)} ETB* · ${bnWhen(ld.at)}` : "none") + `\n` +
      `📤 Last withdrawal: ` +
      (lw ? `*${lw.amount == null ? "—" : admEtb(lw.amount)} ETB* · ${mdEsc(lw.method || "—")} · ${bnWhen(lw.at)}` : "none") + `\n` +
      `🎁 Last bonus: ` +
      (lb ? `*${lb.amount == null ? "—" : admEtb(lb.amount)} ETB* · ${bnWhen(lb.at)}` : "none");
  } else {
    text += `\n\n⚠️ Last deposit / withdrawal / bonus is not available right now.`;
  }

  if (stakes) {
    const total = stakes.reduce((t, r) => t + r.games, 0);
    text += `\n\n🎮 *Games per stake* (total *${total}*)`;
    text += stakes.length
      ? "\n" + stakes.map(r => `🎯 ${admEtb(r.stake)} ETB: *${r.games}* game(s) · ${r.wins} won`).join("\n")
      : `\nNo games played yet.`;
  } else {
    text += `\n\n⚠️ Games per stake is not available right now.`;
  }

  const keyboard = [];
  keyboard.push([
    { text: `📥 Deposits${m ? ` (${m.depositCount})` : ""}`, callback_data: `admin_udep_${user.id}_1` },
    { text: `📤 Withdrawals${m ? ` (${m.withdrawCount})` : ""}`, callback_data: `admin_uwd_${user.id}_1` }
  ]);
  keyboard.push([
    { text: `🎁 Bonuses${m ? ` (${m.bonusCount})` : ""}`, callback_data: `admin_ubon_${user.id}_1` },
    { text: "🎮 Game details", callback_data: `admin_ugame_${user.id}_1` }
  ]);
  keyboard.push([
    user.is_blocked
      ? { text: "✅ Unblock User", callback_data: `admin_unblock_user_${user.id}` }
      : { text: "🚫 Block User", callback_data: `admin_block_user_${user.id}` }
  ]);
  if (user.is_admin !== true) keyboard.push([{ text: "💳 Money Restrictions", callback_data: `fr_u_${user.id}` }]);
  keyboard.push([{ text: "🔄 Refresh", callback_data: `admin_uinfo_${user.id}` }]);   // same card again, updated in place
  keyboard.push([{ text: "👤 Manage Another User", callback_data: "admin_manage_user" }]);
  keyboard.push([{ text: "🏠 Home", callback_data: "admin_home" }]);
  keyboard.push([{ text: "❌ Close", callback_data: "admin_manage_user_cancel" }]);
  return { text, keyboard };
}

// kind: "dep" | "wd"
async function adminUserHistoryView(userId, kind, page) {
  const isDep = kind === "dep";
  const h = isDep
    ? await db.getAdminUserDeposits(userId, page, ADM_HIST_PAGE)
    : await db.getAdminUserWithdrawals(userId, page, ADM_HIST_PAGE);
  const u = await db.getUserByIdForAdmin(userId);

  let text = `${isDep ? "📥 *Deposit history*" : "📤 *Withdrawal history*"}\n` +
    `👤 ${mdEsc(u?.name || "User")} · \`${displayAccountNumber(u?.phone) || "—"}\`\n` +
    `Page *${h.page}* of *${h.pages}* · ${h.total} total\n`;

  if (!h.rows.length) {
    text += `\nNo ${isDep ? "deposits" : "withdrawals"} yet.`;
  } else {
    h.rows.forEach((r, i) => {
      const n = (h.page - 1) * h.pageSize + i + 1;
      text += `\n*${n}.* ${mdEsc(r.method_name || "—")} · *${r.amount == null ? "—" : admEtb(r.amount)} ETB* · ${admStatus(r.status)}` +
        (isDep && r.is_manual_request ? " _(manual request)_" : "") + `\n`;
      if (isDep) {
        text += `    🔖 Ref: \`${r.reference || "—"}\`\n`;
        text += `    🏦 Deposit account: \`${r.deposit_account || "—"}\`\n`;
        if (r.status === "rejected" && r.rejection_reason) text += `    📝 Reason: ${mdEsc(r.rejection_reason)}\n`;
        if (r.depositor_account) text += `    📲 Sent from: \`${r.depositor_account}\`${r.depositor_name ? ` (${mdEsc(r.depositor_name)})` : ""}\n`;
      } else {
        text += `    🏦 Account: \`${displayAccountNumber(r.account_number) || "—"}\`\n`;
      }
      text += `    🕒 ${r.when_text}\n`;
    });
  }

  const pre = isDep ? "admin_udep_" : "admin_uwd_";
  const nav = [];
  if (h.page > 1) nav.push({ text: "⬅️ Previous", callback_data: `${pre}${userId}_${h.page - 1}` });
  if (h.page < h.pages) nav.push({ text: "Next ➡️", callback_data: `${pre}${userId}_${h.page + 1}` });
  const keyboard = [];
  if (nav.length) keyboard.push(nav);
  keyboard.push([
    { text: isDep ? "📤 Withdrawals" : "📥 Deposits", callback_data: `${isDep ? "admin_uwd_" : "admin_udep_"}${userId}_1` },
    { text: "🎁 Bonuses", callback_data: `admin_ubon_${userId}_1` }
  ]);
  keyboard.push([{ text: "⬅️ Back to user", callback_data: `admin_uinfo_${userId}` }]);
  keyboard.push([{ text: "🏠 Home", callback_data: "admin_home" }]);
  return { text, keyboard };
}

const ADM_BONUS_SOURCE = { deposit: "📥 Deposit bonus", game_count: "🎮 Game bonus", signup: "🆕 Sign-up bonus", admin_gift: "📱 Sent by admin" };
const ADM_WINDOW = { daily: "in a day", weekly: "in a week", monthly: "in a month" };

async function adminUserBonusView(userId, page) {
  const h = await db.getAdminUserBonuses(userId, page, ADM_HIST_PAGE);
  const u = await db.getUserByIdForAdmin(userId);
  let m = null;
  try { m = await db.getAdminUserMoneySummary(userId); }
  catch (e) { console.error("getAdminUserMoneySummary:", e.message); }

  let text = `🎁 *Bonus history*\n` +
    `👤 ${mdEsc(u?.name || "User")} · \`${displayAccountNumber(u?.phone) || "—"}\`\n`;
  if (m) text += `🎁 Bonus wallet now: *${admEtb(m.bonusBalance)}* ETB · Total received: *${m.bonusReceivedCount}* time(s) · ${admEtb(m.bonusTotal)} ETB\n`;
  text += `Page *${h.page}* of *${h.pages}* · ${h.total} total\n`;

  if (!h.rows.length) {
    text += `\nNo bonuses yet.`;
  } else {
    h.rows.forEach((r, i) => {
      const n = (h.page - 1) * h.pageSize + i + 1;
      text += `\n*${n}.* ${mdEsc(r.campaign_name || "Bonus")} · *${admEtb(r.awarded_amount)} ETB* · ${admStatus(r.status)}\n`;
      text += `    🏷 ${ADM_BONUS_SOURCE[r.source_type] || mdEsc(r.source_type || "Bonus")}${r.campaign_code ? ` · \`${r.campaign_code}\`` : ""}\n`;
      if (r.source_type === "deposit") {
        text += `    💵 Deposit: ${r.base_amount != null ? `${admEtb(r.base_amount)} ETB` : "—"}`;
        text += r.deposit_reference ? ` · Ref \`${r.deposit_reference}\`\n` : `\n`;
      } else if (r.source_type === "game_count") {
        text += `    🎮 ${r.games_counted || "?"} games ${ADM_WINDOW[r.window_type] || ""}`.trimEnd();
        text += r.base_amount != null ? ` · stakes ${admEtb(r.base_amount)} ETB\n` : `\n`;
      }
      if (Number(r.wagering_requirement) > 0) {
        text += `    🎯 Wagering: ${admEtb(r.wagering_progress)} / ${admEtb(r.wagering_requirement)} ETB\n`;
      }
      text += `    💼 Left: ${admEtb(r.remaining_amount)} ETB`;
      text += Number(r.converted_amount) > 0 ? ` · Converted: ${admEtb(r.converted_amount)} ETB\n` : `\n`;
      text += `    🕒 Given: ${r.when_text}\n`;
      if (r.ended_text) text += `    🏁 Ended: ${r.ended_text}\n`;
      else if (r.expires_text) text += `    ⌛ Expires: ${r.expires_text}\n`;
    });
  }

  const nav = [];
  if (h.page > 1) nav.push({ text: "⬅️ Previous", callback_data: `admin_ubon_${userId}_${h.page - 1}` });
  if (h.page < h.pages) nav.push({ text: "Next ➡️", callback_data: `admin_ubon_${userId}_${h.page + 1}` });
  const keyboard = [];
  if (nav.length) keyboard.push(nav);
  keyboard.push([
    { text: "📥 Deposits", callback_data: `admin_udep_${userId}_1` },
    { text: "📤 Withdrawals", callback_data: `admin_uwd_${userId}_1` }
  ]);
  keyboard.push([{ text: "⬅️ Back to user", callback_data: `admin_uinfo_${userId}` }]);
  keyboard.push([{ text: "🏠 Home", callback_data: "admin_home" }]);
  return { text, keyboard };
}

const ADM_GAME_PAGE = 10;
const ADM_GAME_RESULT = { won: "🏆 Won", lost: "❌ Lost", refunded: "↩️ Refunded", playing: "⏳ In progress" };

async function adminUserGamesView(userId, page) {
  const h = await db.getAdminUserGames(userId, page, ADM_GAME_PAGE);
  const u = await db.getUserByIdForAdmin(userId);
  const s = h.summary;

  let text = `🎮 *Game details*\n` +
    `👤 ${mdEsc(u?.name || "User")} · \`${displayAccountNumber(u?.phone) || "—"}\`\n` +
    `🎯 Played: *${s.played}* · 🏆 Won: *${s.wins}* · ❌ Lost: *${s.played - s.wins}*\n` +
    `💸 Staked: *${admEtb(s.staked)}* ETB · 💰 Won: *${admEtb(s.won)}* ETB\n` +
    `Page *${h.page}* of *${h.pages}* · ${h.total} total\n`;

  if (!h.rows.length) {
    text += `\nNo games yet.`;
  } else {
    h.rows.forEach((r, i) => {
      const n = (h.page - 1) * h.pageSize + i + 1;
      const cards = Number(r.cards) || 0;
      text += `\n*${n}.* 🎯 Stake *${admEtb(r.stake_amount)} ETB*` +
        (cards > 1 ? ` × ${cards} cards = ${admEtb(r.amount_paid)} ETB` : "") +
        ` · ${ADM_GAME_RESULT[r.result] || r.result}` +
        (r.result === "won" ? ` *${admEtb(r.amount_won)} ETB*` : "") + `\n`;
      text += `    🕒 ${r.when_text}${r.game_code ? ` · \`${r.game_code}\`` : ""}\n`;
    });
  }

  const nav = [];
  if (h.page > 1) nav.push({ text: "⬅️ Previous", callback_data: `admin_ugame_${userId}_${h.page - 1}` });
  if (h.page < h.pages) nav.push({ text: "Next ➡️", callback_data: `admin_ugame_${userId}_${h.page + 1}` });
  const keyboard = [];
  if (nav.length) keyboard.push(nav);
  keyboard.push([{ text: "🎁 Bonuses", callback_data: `admin_ubon_${userId}_1` }]);
  keyboard.push([{ text: "⬅️ Back to user", callback_data: `admin_uinfo_${userId}` }]);
  keyboard.push([{ text: "🏠 Home", callback_data: "admin_home" }]);
  return { text, keyboard };
}

async function adminMainOnly(ctx) {
  const admin = await db.getAdminByTelegramId(ctx.from.id);
  if (!admin || admin.admin_role !== "main") {
    await denyAccess(ctx);
    return false;
  }
  return true;
}

bot.callbackQuery(/^admin_uinfo_(\d+)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    if (!(await adminMainOnly(ctx))) return;
    const user = await db.getUserByIdForAdmin(Number(ctx.match[1]));
    if (!user) return respond("reply", ctx, "❌ User not found.");
    const c = await adminUserCard(user);
    await respond("edit", ctx, c.text, { parse_mode: "Markdown", reply_markup: { inline_keyboard: c.keyboard } });
  } catch (e) {
    console.error("admin_uinfo error:", e);
    await respond("reply", ctx, "❌ Something went wrong.");
  }
});

bot.callbackQuery(/^admin_(udep|uwd|ubon|ugame)_(\d+)_(\d+)$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    if (!(await adminMainOnly(ctx))) return;
    const v = ctx.match[1] === "ubon"
      ? await adminUserBonusView(Number(ctx.match[2]), Number(ctx.match[3]))
      : ctx.match[1] === "ugame"
      ? await adminUserGamesView(Number(ctx.match[2]), Number(ctx.match[3]))
      : await adminUserHistoryView(Number(ctx.match[2]), ctx.match[1] === "udep" ? "dep" : "wd", Number(ctx.match[3]));
    await respond("edit", ctx, v.text, { parse_mode: "Markdown", reply_markup: { inline_keyboard: v.keyboard } });
  } catch (e) {
    console.error("admin user history error:", e);
    await respond("reply", ctx, "❌ Something went wrong.");
  }
});

bot.callbackQuery("admin_manage_user", async (ctx) => {

  try {

    await ctx.answerCallbackQuery();

    const admin =
      await db.getAdminByTelegramId(ctx.from.id);

    // Only main admin can manage users
    if (
      !admin ||
      admin.admin_role !== "main"
    ) {

      return denyAccess(ctx);

    }

    pendingAdminUserSearch.set(
      ctx.from.id,
      {
        step: "waiting_phone"
      }
    );

    await respond("edit", ctx, 

      `👤 *Manage User*\n\n` +
      `Send the user's phone number.\n\n` +
      `Example:\n` +
      `\`0912345678\`\n` +
      `or\n` +
      `\`+251912345678\``,

      {
        parse_mode: "Markdown",

        reply_markup: {

          inline_keyboard: [
            [
            {
              text: "🏠 Home",
              callback_data:
                "admin_home"
            }
          ],

            [
              {
                text: "❌ Cancel",
                callback_data:
                  "admin_manage_user_cancel"
              }
            ]

          ]

        }

      }

    );

  } catch (error) {

    console.error(
      "Admin manage user error:",
      error
    );

    await respond("reply", ctx, 
      "❌ Something went wrong."
    );

  }

});

  
bot.callbackQuery(
  /^admin_block_user_(\d+)$/,
  async (ctx) => {

    try {

      await ctx.answerCallbackQuery();

      const admin =
        await db.getAdminByTelegramId(
          ctx.from.id
        );

      if (
        !admin ||
        admin.admin_role !== "main"
      ) {

        return denyAccess(ctx);

      }

      const userId =
        Number(ctx.match[1]);

      const updatedUser =
        await db.setUserBlocked(
          userId,
          true
        );

      if (!updatedUser) {

        return respond("reply", ctx, 
          "❌ User not found."
        );

      }

      await respond("edit", ctx, 

        `🚫 *User Blocked Successfully*\n\n` +

        `👤 Name: *${mdEsc(updatedUser.name || "Unknown")}*\n` +

        `📱 Phone: \`${displayAccountNumber(updatedUser.phone) || "Not available"}\`\n\n` +

        `The user can no longer access the bot.`,

        {
          parse_mode: "Markdown",

          reply_markup: {

            inline_keyboard: [

              [
                {
                  text: "👤 Manage Another User",
                  callback_data:
                    "admin_manage_user"
                }
              ],

              [
                {
                  text: "❌ Close",
                  callback_data:
                    "admin_manage_user_cancel"
                }
              ]

            ]

          }

        }

      );

    } catch (error) {

      console.error(
        "Block user error:",
        error
      );

      await respond("reply", ctx, 
        "❌ Failed to block user."
      );

    }

  }
);

bot.callbackQuery(
  /^set_admin_(main|statistics|withdrawal|broadcast|deposit)_(\d+)$/,
  async (ctx) => {
    try {
      const admin =
        await db.getAdminByTelegramId(
          ctx.from.id
        );

      if (
        !admin ||
        admin.admin_role !== "main"
      ) {
        return denyAccess(ctx);
      }

      const role =
        ctx.match[1];

      const userId =
        Number(ctx.match[2]);

      // Never allow changing yourself
      if (
        String(userId) ===
        String(admin.id)
      ) {
        return await ctx.answerCallbackQuery({
          text: "⚠️ You cannot change your own role.",
          show_alert: true
        });
      }

      const updatedUser =
        await db.setUserAdminRole(
          userId,
          role
        );

      if (!updatedUser) {
        return await ctx.answerCallbackQuery({
          text: "❌ User not found.",
          show_alert: true
        });
      }

      await ctx.answerCallbackQuery({
        text: "✅ Admin role updated."
      });

      const roleNames = {
        main: "👑 Main Admin",
        statistics: "📊 Statistics Admin",
        withdrawal: "💸 Withdrawal Admin",
        broadcast: "📢 Broadcast Admin",
        deposit: "📥 Deposit Admin"
      };

      await respond("edit", ctx, 
        `✅ *Admin Role Updated*\n\n` +
        `👤 Name: *${mdEsc(updatedUser.name || "Unknown")}*\n` +
        `📱 Phone: \`${displayAccountNumber(updatedUser.phone) || "Not available"}\`\n\n` +
        `🔐 New Role: *${roleNames[role]}*`,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "👑 Manage Another Admin",
                  callback_data:
                    "admin_manage_admins"
                }
              ],
              [
                {
                  text: "🏠 Home",
                  callback_data:
                    "admin_home"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {
      console.error(
        "Set admin role error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Failed to update admin role."
      );
    }
  }
);
bot.callbackQuery(
  /^remove_admin_(\d+)$/,
  async (ctx) => {
    try {
      const admin =
        await db.getAdminByTelegramId(
          ctx.from.id
        );

      if (
        !admin ||
        admin.admin_role !== "main"
      ) {
        return denyAccess(ctx);
      }

      const userId =
        Number(ctx.match[1]);

      if (
        String(userId) ===
        String(admin.id)
      ) {
        return await ctx.answerCallbackQuery({
          text: "⚠️ You cannot remove your own admin rights.",
          show_alert: true
        });
      }

      const updatedUser =
        await db.removeUserAdminRole(
          userId
        );

      if (!updatedUser) {
        return await ctx.answerCallbackQuery({
          text: "❌ User not found.",
          show_alert: true
        });
      }

      await ctx.answerCallbackQuery({
        text: "🚫 Admin rights removed."
      });

      await respond("edit", ctx, 
        `🚫 *Admin Rights Removed*\n\n` +
        `👤 Name: *${mdEsc(updatedUser.name || "Unknown")}*\n` +
        `📱 Phone: \`${displayAccountNumber(updatedUser.phone) || "Not available"}\`\n\n` +
        `The user is now a normal user.`,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "👑 Manage Another Admin",
                  callback_data:
                    "admin_manage_admins"
                }
              ],
              [
                {
                  text: "🏠 Home",
                  callback_data:
                    "admin_home"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {
      console.error(
        "Remove admin role error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Failed to remove admin rights."
      );
    }
  }
);

bot.callbackQuery(
  "admin_manage_admins_cancel",
  async (ctx) => {
    await ctx.answerCallbackQuery();

    pendingAdminRoleSearch.delete(
      ctx.from.id
    );

    await respond("edit", ctx, 
      "❌ Admin management cancelled."
    );
  }
);

bot.callbackQuery(
  /^admin_unblock_user_(\d+)$/,
  async (ctx) => {

    try {

      await ctx.answerCallbackQuery();

      const admin =
        await db.getAdminByTelegramId(
          ctx.from.id
        );

      if (
        !admin ||
        admin.admin_role !== "main"
      ) {

        return denyAccess(ctx);

      }

      const userId =
        Number(ctx.match[1]);

      const updatedUser =
        await db.setUserBlocked(
          userId,
          false
        );

      if (!updatedUser) {

        return respond("reply", ctx, 
          "❌ User not found."
        );

      }

      await respond("edit", ctx, 

        `✅ *User Unblocked Successfully*\n\n` +

        `👤 Name: *${mdEsc(updatedUser.name || "Unknown")}*\n` +

        `📱 Phone: \`${displayAccountNumber(updatedUser.phone) || "Not available"}\`\n\n` +

        `The user can access the bot again.`,

        {
          parse_mode: "Markdown",

          reply_markup: {

            inline_keyboard: [

              [
                {
                  text: "👤 Manage Another User",
                  callback_data:
                    "admin_manage_user"
                }
              ],
              [
                {
                  text: "🏠 Home",
                  callback_data:
                    "admin_home"
                }
              ],

              [
                {
                  text: "❌ Close",
                  callback_data:
                    "admin_manage_user_cancel"
                }
              ]

            ]

          }

        }

      );

    } catch (error) {

      console.error(
        "Unblock user error:",
        error
      );

      await respond("reply", ctx, 
        "❌ Failed to unblock user."
      );

    }

  }
);

bot.callbackQuery(
  "admin_manage_user_cancel",
  async (ctx) => {

    try {

      await ctx.answerCallbackQuery();

      pendingAdminUserSearch.delete(
        ctx.from.id
      );

      await respond("edit", ctx, 
        "❌ User management cancelled."
      );

    } catch (error) {

      console.error(
        "Admin manage user cancel error:",
        error
      );

    }

  }
);

// ============================================================
// ADMIN: TOP DEPOSITORS / TOP WITHDRAWERS
// callback: admin_top_<d|w>_<all|30|7>
// ============================================================
const TOP_PERIODS = { all: [null, "All time"], "30": [30, "30 days"], "7": [7, "7 days"] };

bot.callbackQuery(/^admin_top_(d|w)_(all|30|7)$/, async (ctx) => {
  try {
    await answerCallback(ctx);
    const admin = await getCurrentAdminPermission(ctx, "statistics");
    if (!admin) return;
    const kind = ctx.match[1];
    const per = ctx.match[2];
    const [days, perLabel] = TOP_PERIODS[per];
    const rows = kind === "d" ? await db.getTopDepositors(days, 10) : await db.getTopWithdrawers(days, 10);
    const medals = ["🥇", "🥈", "🥉"];
    const title = kind === "d" ? "💎 <b>Top Depositors</b>" : "🏧 <b>Top Withdrawers</b> (approved)";
    const lastLabel = kind === "d" ? "Last deposit" : "Last withdrawal";
    const body = rows.length
      ? rows.map((r, i) =>
          `${medals[i] || `${i + 1}.`} <b>${htmlEsc(r.name || "Unknown")}</b>\n` +
          `    📱 <code>${htmlEsc(displayAccountNumber(r.phone) || "N/A")}</code>\n` +
          `    💰 <b>${histMoney(r.total)} ETB</b> · ${r.n} ${kind === "d" ? "deposit" : "withdrawal"}${r.n === 1 ? "" : "s"}\n` +
          `    🕒 ${lastLabel}: ${htmlEsc(r.last_at || "—")}`
        ).join("\n\n")
      : "No data for this period.";
    const tab = (k, label) => ({ text: (k === kind ? "• " : "") + label, callback_data: `admin_top_${k}_${per}` });
    const pbtn = (p) => ({ text: (p === per ? "• " : "") + TOP_PERIODS[p][1], callback_data: `admin_top_${kind}_${p}` });
    await respond("edit", ctx, `${title}\n<i>${perLabel} · times in Ethiopia time</i>\n\n${body}`, {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [
          [tab("d", "💎 Depositors"), tab("w", "🏧 Withdrawers")],
          [pbtn("all"), pbtn("30"), pbtn("7")],
          [{ text: "⬅️ Statistics", callback_data: "admin_statistics_menu" }, { text: "🏠 Home", callback_data: "admin_home" }]
        ]
      }
    });
  } catch (err) {
    if (/message is not modified/i.test(String(err.message))) return;
    console.error("Top depositors error:", err);
    await respond("reply", ctx, "❌ Could not load the ranking.");
  }
});

// ============================================================
// ADMIN STATISTICS MENU
// ============================================================

// 📊 Statistics menu. The main admin also gets the 👤 new user alerts switch here.
async function showAdminStatisticsMenu(ctx, admin) {
  const isMain = admin?.admin_role === "main";
  const alerts = isMain ? await getAdminAlertSettingsSafe() : null;
  const kb = [
    [{ text: "📊 General Statistics", callback_data: "admin_statistics" }],
    [{ text: "💰 Financial Statistics", callback_data: "admin_financial_statistics" }],
    [{ text: "👤 User Financial Statistics", callback_data: "admin_user_financial_statistics" }],
    [{ text: "🏆 Top Depositors & Withdrawers", callback_data: "admin_top_d_all" }],
    [{ text: "👥 Registered Users", callback_data: "admin_reg_users_1" }],
    [{ text: "🧾 Deposit & Withdrawal Status", callback_data: "admin_dw_table_stats" }],
    [{ text: "🎮 Game details", callback_data: "admin_game_lookup" }, { text: "🏆 Winner cartela", callback_data: "admin_win_lookup" }]
  ];
  let text = "📊 *STATISTICS*\n\nChoose the type of statistics you want to view:";
  if (isMain) {
    const on = alerts.new_user === true;
    kb.push([{ text: `${ADMIN_ALERT_LABEL.new_user}: ${on ? "ON ➜ turn off" : "OFF ➜ turn on"}`, callback_data: "admin_alert_new" }]);
    text += `\n\n${on ? "🔔 ON" : "🔕 OFF"}  *New user alerts*: a message to main + statistics admins when a new player registers.`;
  }
  kb.push([{ text: "🏠 Home", callback_data: "admin_home" }]);
  await respond("edit", ctx, text, { parse_mode: "Markdown", reply_markup: { inline_keyboard: kb } });
}

bot.callbackQuery(
  "admin_statistics_menu",
  async (ctx) => {
    try {
      await answerCallback(ctx);
      const admin = await getCurrentAdminPermission(ctx, "statistics");
      if (!admin) return;
      await showAdminStatisticsMenu(ctx, admin);
    } catch (err) {
      console.error("Admin statistics menu error:", err);
      await respond("reply", ctx, "❌ Could not open statistics.");
    }
  }
);
// ============================================================
// ADMIN: DEPOSIT & WITHDRAWAL STATUS (statistics menu)
// callback: admin_dw_table_stats · deposits (deposits table + manual deposit requests) and withdrawals (withdrawals table)
// ============================================================
bot.callbackQuery("admin_dw_table_stats", async (ctx) => {
  try {
    await answerCallback(ctx);
    const admin = await getCurrentAdminPermission(ctx, "statistics");
    if (!admin) return;
    const st = await db.getDepositWithdrawalTableStats();
    const line = (icon, label, x) => `${icon} ${label}: <b>${histMoney(x.amount)} ETB</b> · ${x.count}` +
      (x.unknown ? ` <i>(${x.unknown} without amount)</i>` : "") + `\n`;
    const block = (title, x) =>
      `${title}\n` +
      line("🤖", "Automatically approved", x.auto) +
      `<i>Manual</i>\n` +
      line("⏳", "Pending", x.pending) +
      line("✅", "Approved", x.approved) +
      line("❌", "Rejected", x.rejected);
    const now = regShortWhen(new Date());
    await respond("edit", ctx,
      `🧾 <b>Deposit &amp; Withdrawal Status</b>\n` +
      `<i>Amount · count · test accounts (TG 1–300) excluded · ${now} Ethiopia time</i>\n\n` +
      block("💎 <b>Deposits</b> (deposits + manual requests)", st.deposits) + `\n` +
      block("🏧 <b>Withdrawals</b>", st.withdrawals),
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "🔄 Refresh", callback_data: "admin_dw_table_stats" }],
            [{ text: "⬅️ Statistics", callback_data: "admin_statistics_menu" }, { text: "🏠 Home", callback_data: "admin_home" }]
          ]
        }
      }
    );
  } catch (err) {
    if (/message is not modified/i.test(String(err.message))) return;
    console.error("Deposit/withdrawal status error:", err);
    await respond("reply", ctx, "❌ Could not load the deposit and withdrawal status.");
  }
});

// ============================================================
// ADMIN: 🎮 GAME DETAILS (statistics menu) — the admin sends a game ID (the code players see, e.g. AB12CD, or the game number)
// and gets the game's status, money, players, winners and, for an interrupted game, the refund state of every player.
// callbacks: admin_game_lookup (ask for the ID), admin_gd_<game id>_<page> (⬅️ / ➡️ pages of 10 players, 🔄 Refresh)
// ============================================================
const GAME_STATUS_TEXT = {
  waiting:   "⏳ Waiting for players",
  selection: "🃏 Cartela selection",
  playing:   "▶️ Playing (numbers being called)",
  completed: "✅ Finished — winner paid",
  cancelled: "🛑 Interrupted / cancelled"
};
const GAME_CANCEL_REASON = {
  no_winner:       "all numbers were called and nobody won",
  stale_game:      "the game was stuck (server cleanup after 15 min)",
  startup_cleanup: "the game server restarted while it was running",
  orphaned_game:   "the game was left unfinished (server cleanup)",
  game_cancelled:  "cancelled"
};
const GAME_PLAYERS_PAGE = 5;    // players per page (⬅️ Previous / Next ➡️)

// The numbers of a game in the order they were CALLED. bingo_games.called_numbers is saved sorted (end_bingo_game sorts it),
// so the order comes from fairness_order (the whole draw order fixed before the game; number k was the k-th call).
// Returns { nums, ordered }: ordered = false when the draw order is missing or does not match (then the list is sorted).
function gameCallOrder(g) {
  const called = (g.called_numbers || []).map(Number);
  const order = Array.isArray(g.fairness_order) ? g.fairness_order.map(Number) : [];
  if (called.length && order.length >= called.length) {
    const first = order.slice(0, called.length);
    const set = new Set(called);
    if (first.every((n) => set.has(n)) && new Set(first).size === set.size) return { nums: first, ordered: true };
  }
  return { nums: called.slice().sort((a, b) => a - b), ordered: false };
}

// 75-ball bingo letter of a number: B 1–15, I 16–30, N 31–45, G 46–60, O 61–75
function bingoLetter(n) { return "BINGO"[Math.min(4, Math.max(0, Math.floor((Number(n) - 1) / 15)))]; }

function gameDuration(a, b) {
  if (!a || !b) return null;
  const sec = Math.max(0, Math.round((new Date(b) - new Date(a)) / 1000));
  return sec >= 60 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${sec} s`;
}

function adminGameDetailsView(d, isMain, page = 1) {
  const g = d.game;
  const players = d.players || [];
  const real = players.filter((p) => !p.is_test);
  const cardsTotal = players.reduce((t, p) => t + Number(p.cards || 0), 0);
  const stuck = ["waiting", "selection", "playing"].includes(g.status) && Number(g.age_seconds) > 15 * 60;

  let t = `🎮 <b>Game ${htmlEsc(g.game_code)}</b>  <i>(#${g.id})</i>\n` +
    `📌 Status: <b>${GAME_STATUS_TEXT[g.status] || htmlEsc(g.status)}</b>\n`;
  if (stuck) t += `⚠️ <b>Looks stuck:</b> not finished after ${Math.round(Number(g.age_seconds) / 60)} min. The game server cancels and refunds stuck games every 10 min.\n`;
  t += `🏠 ${htmlEsc(g.room_name || "—")} · 🎯 Stake <b>${histMoney(g.stake_amount)} ETB</b>\n` +
    `👥 Players: <b>${players.length}</b>` + (players.length !== real.length ? ` (${players.length - real.length} test accounts)` : "") +
    ` · 🃏 Cartelas: <b>${cardsTotal}</b>\n` +
    `🔢 Numbers called: <b>${g.called_count}</b>/75\n` +
    ((g.called_numbers || []).length
      ? (() => { const co = gameCallOrder(g);
          return `<i>${co.ordered ? "In call order" : "Sorted (the call order was not saved for this game)"}:</i> ` +
            co.nums.map((n) => bingoLetter(n) + n).join(" ") + `\n\n`; })()
      : `\n`) +
    `💰 <b>Money</b>\n` +
    `Pot: <b>${histMoney(g.gross_pot)} ETB</b> · Commission ${Number(g.commission_rate)}%: <b>${histMoney(g.commission_amount)} ETB</b>\n` +
    `Prize: <b>${histMoney(g.prize_pool)} ETB</b>` + (g.is_split ? " (split between winners)" : "") + `\n\n` +
    `🕒 <b>Time</b> (Ethiopia)\n` +
    `Created: ${regShortWhen(g.created_at)}\n` +
    (g.started_at ? `Started: ${regShortWhen(g.started_at)}\n` : "") +
    (g.ended_at ? `Ended: ${regShortWhen(g.ended_at)}` + (gameDuration(g.started_at, g.ended_at) ? ` (${gameDuration(g.started_at, g.ended_at)})` : "") + `\n` : "");

  if (d.winners && d.winners.length) {
    t += `\n🏆 <b>Winner${d.winners.length > 1 ? "s" : ""}</b>\n` +
      d.winners.map((w) => `• <b>${htmlEsc(w.name || "Unknown")}</b> (ID ${w.user_id}) · cartela ${w.card_id} · <b>${histMoney(w.payout)} ETB</b>`).join("\n") + "\n";
  }

  // refunds: always for a cancelled game, and for any other game where a refund exists
  const refundedPlayers = players.filter((p) => Number(p.refunded_cards) > 0);
  if (g.status === "cancelled" || refundedPlayers.length) {
    const paid = players.reduce((a, p) => a + Number(p.amount_paid || 0), 0);
    const back = players.reduce((a, p) => a + Number(p.refunded_amount || 0), 0);
    const cardsBack = players.reduce((a, p) => a + Number(p.refunded_cards || 0), 0);
    const missing = players.filter((p) => Number(p.refunded_cards) < Number(p.cards));
    const reason = (players.find((p) => p.refund_reason) || {}).refund_reason;
    const when = players.map((p) => p.refunded_at).filter(Boolean).sort().pop();
    t += `\n💸 <b>Refunds</b>\n` +
      (reason ? `Reason: ${htmlEsc(GAME_CANCEL_REASON[reason] || reason)}\n` : "") +
      `Refunded: <b>${histMoney(back)} ETB</b> of ${histMoney(paid)} ETB paid · ${cardsBack}/${cardsTotal} cartelas\n` +
      (when ? `Refunded at: ${regShortWhen(when)}\n` : "") +
      (g.status === "cancelled"
        ? (missing.length ? `⚠️ <b>${missing.length} player(s) NOT fully refunded</b> (marked ⚠️ below)\n` : `✅ Every player was refunded\n`)
        : "");
  }

  if (players.length) {
    const resultOf = (p) => {
      if (Number(p.cards) > 0 && Number(p.refunded_cards) >= Number(p.cards)) return `↩️ refunded ${histMoney(p.refunded_amount)} ETB`;
      if (Number(p.refunded_cards) > 0) return `⚠️ partly refunded ${histMoney(p.refunded_amount)} ETB (${p.refunded_cards}/${p.cards} cartelas)`;
      if (g.status === "cancelled") return "⚠️ NOT refunded";
      if (Number(p.amount_won) > 0) return `🏆 won ${histMoney(p.amount_won)} ETB`;
      if (g.status === "completed") return "❌ lost";
      return "⏳ in game";
    };
    const pages = Math.max(1, Math.ceil(players.length / GAME_PLAYERS_PAGE));
    const pg = Math.min(Math.max(1, Number(page) || 1), pages);
    const from = (pg - 1) * GAME_PLAYERS_PAGE;
    t += `\n👥 <b>Players</b> · page <b>${pg}/${pages}</b>\n`;
    for (const [k, p] of players.slice(from, from + GAME_PLAYERS_PAGE).entries()) {
      const i = from + k;
      const ids = (p.card_ids || []).join(", ");
      t += `${i + 1}. <b>${htmlEsc(p.name || "Unknown")}</b> · ID ${p.user_id}` + (p.is_test ? " · 🤖 test" : "") +
        (isMain && p.phone && !p.is_test ? ` · <code>${htmlEsc(displayAccountNumber(p.phone))}</code>` : "") + `\n` +
        `    🃏 ${p.cards} cartela${Number(p.cards) === 1 ? "" : "s"}${ids ? ` (${htmlEsc(ids)})` : ""} · paid ${histMoney(p.amount_paid)} ETB · ${resultOf(p)}` +
        (p.is_disqualified ? " · 🚫 disqualified" : "") + `\n`;
    }
  } else {
    t += `\n👥 No players in this game.\n`;
  }
  return t;
}

function gameDetailsKeyboard(gameId, page = 1, playerCount = 0, hasWinners = false) {
  const kb = [];
  const pages = Math.max(1, Math.ceil(playerCount / GAME_PLAYERS_PAGE));
  const nav = [];
  if (gameId && page > 1) nav.push({ text: "⬅️ Previous", callback_data: `admin_gd_${gameId}_${page - 1}` });
  if (gameId && page < pages) nav.push({ text: "Next ➡️", callback_data: `admin_gd_${gameId}_${page + 1}` });
  if (nav.length) kb.push(nav);
  if (gameId) kb.push([{ text: "🔄 Refresh", callback_data: `admin_gd_${gameId}_${page}` }]);
  if (gameId && hasWinners) kb.push([{ text: "🏆 Winner cartela", callback_data: `admin_wc_${gameId}_1` }]);
  kb.push([{ text: "🎮 Another game", callback_data: "admin_game_lookup" }]);
  kb.push([{ text: "⬅️ Statistics", callback_data: "admin_statistics_menu" }, { text: "🏠 Home", callback_data: "admin_home" }]);
  return { inline_keyboard: kb };
}

async function sendGameDetails(ctx, admin, input, mode, page = 1) {
  const d = await db.getAdminGameDetails(input);
  if (!d) {
    await respond(mode, ctx,
      `🔎 No game found for <code>${htmlEsc(String(input).slice(0, 40))}</code>.\n\nSend another game ID, or go back.`,
      { parse_mode: "HTML", reply_markup: gameDetailsKeyboard(null) });
    return false;
  }
  const pages = Math.max(1, Math.ceil(d.players.length / GAME_PLAYERS_PAGE));
  const pg = Math.min(Math.max(1, Number(page) || 1), pages);
  await respond(mode, ctx, adminGameDetailsView(d, admin.admin_role === "main", pg),
    { parse_mode: "HTML", reply_markup: gameDetailsKeyboard(d.game.id, pg, d.players.length, (d.winners || []).length > 0) });
  return true;
}

bot.callbackQuery("admin_game_lookup", async (ctx) => {
  try {
    await answerCallback(ctx);
    const admin = await getCurrentAdminPermission(ctx, "statistics");
    if (!admin) return;
    clearPendingState(ctx.from.id);
    pendingGameLookup.set(ctx.from.id, { exp: Date.now() + 10 * 60 * 1000, kind: "details" });
    await respond("edit", ctx,
      "🎮 <b>Game details</b>\n\nSend the <b>game ID</b> (the code players see, for example <code>AB12CD</code>, or the game number).",
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "⬅️ Statistics", callback_data: "admin_statistics_menu" }]] } });
  } catch (err) {
    console.error("admin_game_lookup error:", err);
    await respond("reply", ctx, "❌ Could not open game details.");
  }
});

// the admin's answer: one game ID. Stays waiting after "not found" so another ID can be sent straight away.
async function gameLookupTextHook(ctx, telegramId, text) {
  const wait = pendingGameLookup.get(telegramId);
  if (!wait) return false;
  if (Date.now() > wait.exp || text.startsWith("/")) { pendingGameLookup.delete(telegramId); return false; }
  const admin = await getCurrentAdmin(ctx);
  if (!admin || !["main", "statistics"].includes(admin.admin_role)) { pendingGameLookup.delete(telegramId); return false; }
  try {
    const found = wait.kind === "winner"
      ? await sendWinnerCards(ctx, admin, text, "reply")
      : await sendGameDetails(ctx, admin, text, "reply");
    if (found) pendingGameLookup.delete(telegramId);   // found: done ("🎮 Another game" asks again); not found: send another ID
  } catch (err) {
    console.error("game lookup error:", err);
    await respond("reply", ctx, "❌ Could not load that game. Try again.");
  }
  return true;
}

bot.callbackQuery(/^admin_gd_(\d+)(?:_(\d+))?$/, async (ctx) => {
  try {
    await answerCallback(ctx);
    const admin = await getCurrentAdminPermission(ctx, "statistics");
    if (!admin) return;
    await sendGameDetails(ctx, admin, Number(ctx.match[1]), "edit", Number(ctx.match[2]) || 1);   // a number = the game's id (not a code)
  } catch (err) {
    console.error("admin_gd error:", err);
    await respond("reply", ctx, "❌ Could not load that game.");
  }
});

// ============================================================
// ADMIN: 🏆 WINNER CARTELA (statistics menu) — the admin sends a game ID and sees the called numbers and every winning
// cartela drawn as a 5×5 grid ([n] = called), with the cartela number, the winning line and who owns it.
// callbacks: admin_win_lookup (ask for the ID), admin_wc_<game id>_<page> (3 cartelas per page, 🔄 Refresh)
// ============================================================
const WIN_CARDS_PAGE = 3;
const WIN_PATTERNS = [
  ["Row 1", [0, 1, 2, 3, 4]], ["Row 2", [5, 6, 7, 8, 9]], ["Row 3", [10, 11, 12, 13, 14]], ["Row 4", [15, 16, 17, 18, 19]], ["Row 5", [20, 21, 22, 23, 24]],
  ["Column B", [0, 5, 10, 15, 20]], ["Column I", [1, 6, 11, 16, 21]], ["Column N", [2, 7, 12, 17, 22]], ["Column G", [3, 8, 13, 18, 23]], ["Column O", [4, 9, 14, 19, 24]],
  ["Diagonal ↘", [0, 6, 12, 18, 24]], ["Diagonal ↙", [4, 8, 12, 16, 20]], ["Four corners", [0, 4, 20, 24]]
];

// the cartela as monospace text: [12] = called, FREE = centre
function cartelaGrid(nums, called) {
  const cs = new Set(called || []);
  const cell = (n, i) => {
    if (i === 12) return "FREE";
    const v = String(n).padStart(2, " ");
    return cs.has(Number(n)) ? `[${v}]` : ` ${v} `;
  };
  let out = "  B    I    N    G    O\n";
  for (let r = 0; r < 5; r++) out += nums.slice(r * 5, r * 5 + 5).map((n, c) => cell(n, r * 5 + c)).join(" ") + "\n";
  return out;
}

function winningLines(nums, called) {
  const cs = new Set(called || []);
  const hit = (i) => i === 12 || cs.has(Number(nums[i]));
  return WIN_PATTERNS.filter(([, p]) => p.every(hit)).map(([name]) => name);
}

function winnerCardsView(d, isMain, page) {
  const g = d.game;
  const co = gameCallOrder(g);
  const called = co.nums;
  const winners = d.winners || [];
  const pages = Math.max(1, Math.ceil(winners.length / WIN_CARDS_PAGE));
  const pg = Math.min(Math.max(1, Number(page) || 1), pages);

  let t = `🏆 <b>Winner cartela — game ${htmlEsc(g.game_code)}</b>  <i>(#${g.id})</i>\n` +
    `📌 Status: <b>${GAME_STATUS_TEXT[g.status] || htmlEsc(g.status)}</b> · 🎯 Stake ${histMoney(g.stake_amount)} ETB\n` +
    `🔢 Called numbers (<b>${called.length}</b>, ${co.ordered ? "in call order" : "sorted: the call order was not saved for this game"}):\n` +
    (called.length ? called.map((n) => bingoLetter(n) + n).join(" ") : "none") + `\n` +
    (called.length && co.ordered ? `🎯 Winning (last) number: <b>${bingoLetter(called[called.length - 1])}${called[called.length - 1]}</b> · call #${called.length}\n` : "");

  if (!winners.length) {
    t += `\n` + (g.status === "cancelled"
      ? "🛑 This game has <b>no winner</b>: it was interrupted / cancelled (see 🎮 Game details for the refunds)."
      : g.status === "completed"
        ? "ℹ️ No winning cartela is stored for this game."
        : "⏳ This game is not finished yet, there is no winner.");
    return { text: t, page: pg, pages };
  }

  t += `\n🏆 Winning cartelas: <b>${winners.length}</b>` + (winners.length > WIN_CARDS_PAGE ? ` · page <b>${pg}/${pages}</b>` : "") + `\n`;
  const from = (pg - 1) * WIN_CARDS_PAGE;
  winners.slice(from, from + WIN_CARDS_PAGE).forEach((w, k) => {
    const nums = Array.isArray(w.card_data?.numbers) ? w.card_data.numbers.map(Number) : [];
    t += `\n<b>${from + k + 1}. Cartela #${w.card_id}</b> · 💰 <b>${histMoney(w.payout)} ETB</b>\n` +
      `👤 Owner: <b>${htmlEsc(w.name || "Unknown")}</b> · ID ${w.user_id}` +
      (w.telegram_username ? ` · @${htmlEsc(w.telegram_username)}` : "") +
      (isMain && w.phone ? ` · <code>${htmlEsc(displayAccountNumber(w.phone))}</code>` : "") + `\n`;
    if (nums.length === 25) {
      const lines = winningLines(nums, called);
      t += `<pre>${htmlEsc(cartelaGrid(nums, called))}</pre>` +
        `✅ Winning line: <b>${lines.length ? htmlEsc(lines.join(", ")) : "—"}</b>\n`;
    } else {
      t += `⚠️ The numbers of this cartela were not stored with the game.\n`;
    }
  });
  t += `\n<i>[n] = called number · FREE = free centre</i>`;
  return { text: t, page: pg, pages };
}

function winnerCardsKeyboard(gameId, page, pages) {
  const kb = [];
  if (gameId) {
    const nav = [];
    if (page > 1) nav.push({ text: "⬅️ Previous", callback_data: `admin_wc_${gameId}_${page - 1}` });
    if (page < pages) nav.push({ text: "Next ➡️", callback_data: `admin_wc_${gameId}_${page + 1}` });
    if (nav.length) kb.push(nav);
    kb.push([{ text: "🔄 Refresh", callback_data: `admin_wc_${gameId}_${page}` }, { text: "🎮 Game details", callback_data: `admin_gd_${gameId}_1` }]);
  }
  kb.push([{ text: "🏆 Another game", callback_data: "admin_win_lookup" }]);
  kb.push([{ text: "⬅️ Statistics", callback_data: "admin_statistics_menu" }, { text: "🏠 Home", callback_data: "admin_home" }]);
  return { inline_keyboard: kb };
}

async function sendWinnerCards(ctx, admin, input, mode, page = 1) {
  const d = await db.getAdminGameWinnerCards(input);
  if (!d) {
    await respond(mode, ctx,
      `🔎 No game found for <code>${htmlEsc(String(input).slice(0, 40))}</code>.\n\nSend another game ID, or go back.`,
      { parse_mode: "HTML", reply_markup: winnerCardsKeyboard(null) });
    return false;
  }
  const v = winnerCardsView(d, admin.admin_role === "main", page);
  await respond(mode, ctx, v.text, { parse_mode: "HTML", reply_markup: winnerCardsKeyboard(d.game.id, v.page, v.pages) });
  return true;
}

bot.callbackQuery("admin_win_lookup", async (ctx) => {
  try {
    await answerCallback(ctx);
    const admin = await getCurrentAdminPermission(ctx, "statistics");
    if (!admin) return;
    clearPendingState(ctx.from.id);
    pendingGameLookup.set(ctx.from.id, { exp: Date.now() + 10 * 60 * 1000, kind: "winner" });
    await respond("edit", ctx,
      "🏆 <b>Winner cartela</b>\n\nSend the <b>game ID</b> (the code players see, for example <code>AB12CD</code>, or the game number).",
      { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "⬅️ Statistics", callback_data: "admin_statistics_menu" }]] } });
  } catch (err) {
    console.error("admin_win_lookup error:", err);
    await respond("reply", ctx, "❌ Could not open winner cartela.");
  }
});

bot.callbackQuery(/^admin_wc_(\d+)_(\d+)$/, async (ctx) => {
  try {
    await answerCallback(ctx);
    const admin = await getCurrentAdminPermission(ctx, "statistics");
    if (!admin) return;
    await sendWinnerCards(ctx, admin, Number(ctx.match[1]), "edit", Number(ctx.match[2]) || 1);
  } catch (err) {
    console.error("admin_wc error:", err);
    await respond("reply", ctx, "❌ Could not load the winner cartela.");
  }
});

// ============================================================
// ADMIN: REGISTERED USERS LIST (statistics menu)
// callback: admin_reg_users_<page>  · 5 users per page, newest registration first
// ============================================================
const REG_USERS_PAGE_SIZE = 5;

// short Ethiopia-time date for the list: "21/11/26 17:42"
function regShortWhen(ts) {
  if (!ts) return "—";
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Addis_Ababa", day: "2-digit", month: "2-digit", year: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date(ts)).map(x => [x.type, x.value]));
    return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
  } catch (_) { return "—"; }
}

bot.callbackQuery(/^admin_reg_users_(\d+)$/, async (ctx) => {
  try {
    await answerCallback(ctx);
    const admin = await getCurrentAdminPermission(ctx, "statistics");
    if (!admin) return;
    const res = await db.getRegisteredUsersPage(Number(ctx.match[1]) || 1, REG_USERS_PAGE_SIZE);
    const start = (res.page - 1) * res.pageSize;
    const status = (u) => u.is_blocked ? "🚫 Blocked" : (u.is_active === false ? "⏸ Inactive" : "🟢 Active");
    // "<b>150.00 ETB</b> · 2"  (approved amount · count)
    const amt = (a, n) => `<b>${histMoney(a)} ETB</b> · ${n}`;
    const moneyLines = (r, pad) =>
      `${pad}💰 Deposits: ${amt(r.dep_a, r.dep_n)}\n` +
      `${pad}🏧 Withdrawals: ${amt(r.wd_a, r.wd_n)}\n` +
      `${pad}🎁 Bonuses received: ${amt(r.bn_a, r.bn_n)}\n` +
      `${pad}🎁 Bonus balance now: <b>${histMoney(r.bn_bal)} ETB</b>\n`;
    const body = res.rows.length
      ? res.rows.map((u, i) =>
          `<b>${start + i + 1}. ${htmlEsc(u.name || "Unknown")}</b>\n` +
          `    🆔 ID: <code>${u.id}</code> · TG: <code>${htmlEsc(u.telegram_id)}</code>\n` +
          `    📱 <code>${htmlEsc(displayAccountNumber(u.phone) || "N/A")}</code>\n` +
          `    🔗 Username: ${u.telegram_username ? "@" + htmlEsc(u.telegram_username) : "none"}\n` +
          moneyLines(u, "    ") +
          `    ${status(u)}\n` +
          `    📅 Reg: ${regShortWhen(u.created_at)}\n` +
          `    🕒 Last: ${u.last_online ? `${regShortWhen(u.last_online)} (${admAgo(u.last_online)})` : "never"}`
        ).join("\n\n")
      : "No registered users yet.";
    const nav = [];
    if (res.page > 1) nav.push({ text: "⬅️ Previous", callback_data: `admin_reg_users_${res.page - 1}` });
    if (res.page < res.pages) nav.push({ text: "Next ➡️", callback_data: `admin_reg_users_${res.page + 1}` });
    const keyboard = [];
    if (nav.length) keyboard.push(nav);
    keyboard.push([{ text: "⬅️ Statistics", callback_data: "admin_statistics_menu" }, { text: "🏠 Home", callback_data: "admin_home" }]);
    await respond("edit", ctx,
      `👥 <b>Registered Users</b>\n` +
      `<i>Newest first · approved deposits and withdrawals: amount · count · times in Ethiopia time</i>\n\n` +
      `<b>All users (${res.total})</b>\n` +
      moneyLines(res.totals, "") + `\n` +
      `Page <b>${res.page}/${res.pages}</b>\n\n${body}`,
      { parse_mode: "HTML", reply_markup: { inline_keyboard: keyboard } }
    );
  } catch (err) {
    if (/message is not modified/i.test(String(err.message))) return;
    console.error("Registered users list error:", err);
    await respond("reply", ctx, "❌ Could not load the registered users list.");
  }
});


// ============================================================
// ADMIN FINANCIAL STATISTICS
// ============================================================

bot.callbackQuery(
  "admin_financial_statistics",
  async (ctx) => {
    try {
      await answerCallback(ctx);

      const admin =
        await getCurrentAdminPermission(
          ctx,
          "statistics"
        );

      if (!admin) {
        return;
      }

      const stats =
        await db.getAdminFinancialStatistics();

      let message =
        "💰 *FINANCIAL STATISTICS*\n\n";

      // ========================================================
      // PAYMENT ACCOUNTS
      // ========================================================

      message +=
        "💳 *PAYMENT ACCOUNTS*\n\n";

      if (
        !stats.accounts ||
        stats.accounts.length === 0
      ) {
        message +=
          "No payment accounts found.\n\n";
      } else {
        stats.accounts.forEach(
          (account, index) => {
            message +=
              `${index + 1}. ` +
              `${account.paymentMethodEmoji} ` +
              `*${account.accountName}*\n`;

            message +=
              `📱 Account: \`${displayAccountNumber(account.accountNumber)}\`\n`;

            message +=
              `💳 Method: *${account.paymentMethodName}*\n`;

            message +=
              `💰 Balance: *${account.balance.toFixed(2)} ETB*\n\n`;

            message +=
              `💎 Deposits: *${account.depositCount}*\n`;

            message +=
              `   💰 Amount: *${account.depositAmount.toFixed(2)} ETB*\n`;

            message +=
              `🏧 Withdrawals: *${account.withdrawalCount}*\n`;

            message +=
              `   💰 Amount: *${account.withdrawalAmount.toFixed(2)} ETB*\n\n`;

            message +=
              "────────────────────\n\n";
          }
        );
      }

      // ========================================================
      // OVERALL TOTALS
      // ========================================================

      message +=
        "📊 *OVERALL TOTALS*\n\n";

      message +=
        `💎 Total Deposits: *${stats.totalDepositCount}*\n`;

      message +=
        `💰 Deposit Amount: *${stats.totalDepositAmount.toFixed(2)} ETB*\n\n`;

      message +=
        `🏧 Total Withdrawals: *${stats.totalWithdrawalCount}*\n`;

      message +=
        `💰 Withdrawal Amount: *${stats.totalWithdrawalAmount.toFixed(2)} ETB*`;

      await respond("edit", ctx, 
        message,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "🔄 Refresh",
                  callback_data:
                    "admin_financial_statistics"
                }
              ],
              [
                {
                  text: "⬅️ Statistics",
                  callback_data:
                    "admin_statistics_menu"
                },
                {
                  text: "🏠 Home",
                  callback_data:
                    "admin_home"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {
      console.error(
        "Admin financial statistics error:",
        err
      );

      try {
        await respond("edit", ctx, 
          "❌ Could not load financial statistics.",
          {
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: "⬅️ Statistics",
                    callback_data:
                      "admin_statistics_menu"
                  },
                  {
                    text: "🏠 Home",
                    callback_data:
                      "admin_home"
                  }
                ]
              ]
            }
          }
        );
      } catch (editError) {
        console.error(
          "Could not display financial statistics error:",
          editError
        );
      }
    }
  }
);
// ============================================================
// ADMIN USER FINANCIAL STATISTICS
// ============================================================

// one line of the user financial statistics: "⏳ Pending: *150.00 ETB* · 3" (+ "· ❔2" = requests with no amount saved)
function statLine(label, amount, count, unknown = 0) {
  return `${label}: *${Number(amount || 0).toFixed(2)} ETB* · ${count}` + (unknown > 0 ? ` · ❔${unknown}` : "") + `\n`;
}

bot.callbackQuery(
  "admin_user_financial_statistics",
  async (ctx) => {

    try {

      await answerCallback(ctx);

      const admin =
        await getCurrentAdminPermission(
          ctx,
          "statistics"
        );

      if (!admin) {
        return;
      }

      clearPendingState(ctx.from.id);

      pendingAdminRoleSearch.set(
        ctx.from.id,
        {
          step: "financial_statistics_phone"
        }
      );

      await respond("edit", ctx, 
        "👤 *USER FINANCIAL STATISTICS*\n\n" +
        "Please send the user's phone number.\n\n" +
        "Example:\n" +
        "`0912345678`\n" +
        "or\n" +
        "`+251912345678`",
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "⬅️ Statistics",
                  callback_data:
                    "admin_statistics_menu"
                }
              ],
              [
                {
                  text: "🏠 Home",
                  callback_data:
                    "admin_home"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {

      console.error(
        "Admin user financial statistics search error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Something went wrong."
      );

    }

  }
);
// ============================================================
// ADMIN STATISTICS
// ============================================================

bot.callbackQuery(
  "admin_statistics",
  async (ctx) => {

    try {

      await answerCallback(ctx);

      // ------------------------------------------
      // Verify admin
      // ------------------------------------------

      const admin =
  await getCurrentAdminPermission(
    ctx,
    "statistics"
  );

if (!admin) {
  return;
}


      // ------------------------------------------
      // Get statistics
      // ------------------------------------------

      const stats =
        await db.getAdminStatistics();


      // ------------------------------------------
      // Display statistics
      // ------------------------------------------

      const message =
        `📊 *${mdEsc(BOT_TITLE.toUpperCase())} STATISTICS*\n\n` +

        `📥 *Deposits*\n` +
        `✅ Completed: *${stats.completedDeposits}* · ${admEtb(stats.completedDepositAmount)} ETB\n` +
        `👤 Manually approved: *${stats.manualApprovedDeposits}*\n` +
        `⏳ Manual waiting: *${stats.manualPendingDeposits}*\n` +
        `❌ Manual rejected: *${stats.manualRejectedDeposits}*\n\n` +

        `💸 *Withdrawals*\n` +
        `⏳ Pending: *${stats.pendingWithdrawals}*\n` +
        `✅ Approved: *${stats.approvedWithdrawals}*\n` +
        `❌ Rejected: *${stats.rejectedWithdrawals}*\n\n` +

        `👥 *Users*\n` +
        `🟢 Active Users: *${stats.activeUsers}*\n` +
        `⚪ Inactive Users: *${stats.inactiveUsers}*\n` +
        `🔴 Blocked Users: *${stats.blockedUsers}*` +

        // the admin counts are shown to the main admin only
        (admin.admin_role === "main"
          ? `\n\n` +
            `👑 Main Admin: *${stats.mainAdmin}*\n` +
            `📊 Statistics Admin: *${stats.statisticsAdmin}*\n` +
            `💸 Withdrawal Admin: *${stats.withdrawalAdmin}*\n` +
            `📢 Broadcast Admin: *${stats.broadcastAdmin}*\n` +
            `📥 Deposit Admin: *${stats.depositAdmin}*`
          : "");


      await respond("reply", ctx, 
        message,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "🔄 Refresh",
                  callback_data: "admin_statistics"
                }
              ],
              [
                {
                   text: "⬅️ Statistics",
                   callback_data:
                   "admin_statistics_menu"
                },
                {
                  text: "🏠 Home",
                  callback_data: "admin_home"
                }
              ]
            ]
          }
        }
      );


    } catch (err) {

      console.error(
        "Admin statistics error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not load statistics."
      );

    }

  }
);
// ============================================================
// ADMIN — PAYMENT ACCOUNT MANAGEMENT
// ============================================================
//
// Flow:
//
// Accounts
//    ├── Add Account
//    │      └── Payment Method
//    │             └── Account Name
//    │                    └── Account Number
//    │                           └── Initial Balance
//    │                                  └── Save
//    │
//    └── Manage Accounts
//           └── Activate / Deactivate
//
// Account-number normalization:
// ONLY Mobile / ሞባይል is normalized.
// ============================================================


// ============================================================
// SHOW PAYMENT ACCOUNTS MENU
// ============================================================

// ============================================================
// SHOW PAYMENT ACCOUNTS MENU
// ============================================================

async function showAdminAccounts(ctx) {
  const admin = await getCurrentAdmin(ctx);

  if (!admin) {
    return;
  }

  try {
    const accounts =
      await db.getAllPaymentAccountsForAdmin();

    let message =
      "💳 *PAYMENT ACCOUNTS*\n\n";

    if (!accounts || accounts.length === 0) {
      message +=
        "No payment accounts have been created yet.\n\n";
    } else {
      accounts.forEach((account, index) => {
        const methodName =
          account.pm_amharic_name ||
          account.pm_name ||
          "Payment Method";

        const typeName =
          account.pt_amharic_name ||
          account.pt_name ||
          "";

        const activeStatus =
          account.is_active
            ? "🟢 Active"
            : "🔴 Inactive";

        const removedStatus =
          account.is_removed
            ? "🗑️ Removed"
            : "✅ Not removed";

        message +=
          `${index + 1}. ${account.pm_emoji || "💳"} *${account.account_name}*\n` +
          `💳 Method: *${methodName}*\n`;

        if (typeName) {
          message +=
            `📂 Type: *${typeName}*\n`;
        }

        message +=
          `📱 Account: \`${displayAccountNumber(account.account_number)}\`\n` +
          `💰 Balance: *${account.balance} ETB*\n` +
          `📌 Status: ${activeStatus}\n\n`;
      });
    }

    const keyboard = [];

    // ----------------------------------------------------------
    // ACCOUNT ACTION BUTTONS
    // ----------------------------------------------------------

    if (accounts && accounts.length > 0) {
      for (const account of accounts) {

        // Edit
        keyboard.push([
          {
            text:
              `✏️ Edit ${account.account_name}`,
            callback_data:
              `admin_account_edit_${account.id}`
          }
        ]);

        // Activate / Deactivate
        keyboard.push([
          {
            text:
              account.is_active
                ? `🔴 Deactivate ${account.account_name}`
                : `🟢 Activate ${account.account_name}`,

            callback_data:
              `admin_account_toggle_${account.id}_${account.is_active ? "0" : "1"}`
          }
        ]);

        // Remove (asks for confirmation; removed accounts disappear from this list)
        keyboard.push([
          {
            text: `🗑️ Remove ${account.account_name}`,
            callback_data: `admin_account_rmc_${account.id}`
          }
        ]);
      }
    }

    // ----------------------------------------------------------
    // MAIN BUTTONS
    // ----------------------------------------------------------

    keyboard.push([
      {
        text: "➕ Add Account",
        callback_data: "admin_account_add"
      }
    ]);

    let removedCount = 0;
    try { removedCount = await db.countRemovedPaymentAccounts(); } catch (err) { console.error("countRemovedPaymentAccounts:", err.message); }
    keyboard.push([
      {
        text: removedCount > 0 ? `♻️ Restore a removed account (${removedCount})` : "♻️ Restore a removed account",
        callback_data: "admin_account_rsearch"
      }
    ]);

    keyboard.push([
      {
        text: "🔄 Refresh",
        callback_data: "admin_accounts"
      },
      {
        text: "🏠 Home",
        callback_data: "admin_home"
      }
    ]);

    const options = {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: keyboard
      }
    };

    if (ctx.callbackQuery) {
      try {
        await respond("edit", ctx, 
          message,
          options
        );
      } catch (err) {
        await respond("reply", ctx, 
          message,
          options
        );
      }
    } else {
      await respond("reply", ctx, 
        message,
        options
      );
    }

  } catch (err) {
    console.error(
      "Admin accounts screen error:",
      err
    );

    await respond("reply", ctx, 
      "❌ Could not load payment accounts."
    );
  }
}


// ============================================================
// ADMIN ACCOUNTS BUTTON
// ============================================================

bot.callbackQuery(
  "admin_accounts",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    // Do not leave an unfinished account creation flow.
    delete pendingAdminAccount[
      admin.telegram_id
    ];

    await showAdminAccounts(
      ctx
    );

  }
);


// ============================================================
// ADD ACCOUNT — SELECT PAYMENT METHOD
// ============================================================

bot.callbackQuery(
  "admin_account_add",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    try {

      const paymentMethods =
        await db.getPaymentMethods();

      if (
        !paymentMethods ||
        paymentMethods.length === 0
      ) {

        return respond("reply", ctx, 
          "❌ No active payment methods are available."
        );

      }


      const keyboard =
        paymentMethods.map(
          (pm) => [

            {
              text:
                `${pm.emoji || "💳"} ${pm.amharic_name || pm.name}`,

              callback_data:
                `admin_account_method_${pm.id}`
            }

          ]
        );


      keyboard.push([
        {
          text:
            "↩️ Back",

          callback_data:
            "admin_accounts"
        }
      ]);


      await respond("edit", ctx, 
        "➕ *ADD PAYMENT ACCOUNT*\n\n" +
        "First select the *payment method*:",
        {
          parse_mode:
            "Markdown",

          reply_markup: {
            inline_keyboard:
              keyboard
          }
        }
      );

    } catch (err) {

      console.error(
        "Admin add account method error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not load payment methods."
      );

    }

  }
);


// ============================================================
// ADD ACCOUNT — PAYMENT METHOD SELECTED
// ============================================================

bot.callbackQuery(
  /^admin_account_method_(\d+)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const paymentMethodId =
      Number(
        ctx.match[1]
      );

    try {

      const method =
        await db.getPaymentMethodById(
          paymentMethodId
        );

      if (!method) {

        return respond("reply", ctx, 
          "❌ Payment method not found."
        );

      }


      pendingAdminAccount[
        admin.telegram_id
      ] = {

        step:
          "account_name",

        paymentMethodId:
          paymentMethodId,

        paymentMethod:
          method,

        paymentTypeName:
          method.type_name,

        paymentTypeAmharicName:
          method.am_type_name

      };


      await respond("edit", ctx, 

        "➕ *ADD PAYMENT ACCOUNT*\n\n" +

        `💳 Payment Method: *${method.amharic_name || method.name}*\n` +

        `📂 Payment Type: *${method.am_type_name || method.type_name || "-"}*\n\n` +

        "Please enter the *account name*.\n\n" +

        "Example:\n" +
        `\`${BOT_NAME} Telebirr\``,

        {

          parse_mode:
            "Markdown",

          reply_markup: {

            inline_keyboard: [

              [

                {

                  text:
                    "❌ Cancel",

                  callback_data:
                    "admin_account_cancel"

                }

              ]

            ]

          }

        }

      );

    } catch (err) {

      console.error(
        "Admin account method selection error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not select the payment method."
      );

    }

  }
);


// ============================================================
// ADD ACCOUNT — CANCEL
// ============================================================

bot.callbackQuery(
  "admin_account_cancel",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    delete pendingAdminAccount[
      admin.telegram_id
    ];

    await showAdminAccounts(
      ctx
    );

  }
);


// ============================================================
// TOGGLE ACCOUNT ACTIVE / INACTIVE
// ============================================================

bot.callbackQuery(
  /^admin_account_toggle_(\d+)_(0|1)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(
      ctx,
      "Updating account..."
    );

    const accountId =
      Number(ctx.match[1]);

    const isActive =
      ctx.match[2] === "1";

    try {

      const account =
        await db.setPaymentAccountActive(
          accountId,
          isActive
        );

      if (!account) {
        return respond("reply", ctx, 
          "❌ Payment account not found or it is deleted."
        );
      }

      await showAdminAccounts(ctx);

    } catch (err) {

      console.error(
        "Payment account toggle error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not change the account status."
      );
    }
  }
);

// ============================================================
// DELETE / UNDELETE PAYMENT ACCOUNT
// ============================================================

bot.callbackQuery(
  /^admin_account_remove_(\d+)_(0|1)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    const accountId =
      Number(ctx.match[1]);

    const shouldRemove =
      ctx.match[2] === "1";

    await answerCallback(
      ctx,
      shouldRemove
        ? "Deleting account..."
        : "Restoring account..."
    );

    try {

      const account =
        await db.setPaymentAccountRemoved(
          accountId,
          shouldRemove
        );

      if (!account) {
        return respond("reply", ctx, 
          "❌ Payment account not found."
        );
      }

      await showAdminAccounts(ctx);

    } catch (err) {

      console.error(
        "Payment account delete/undelete error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not change the deleted status."
      );
    }
  }
);

// ============================================================
// REMOVE (confirm) / RESTORE BY NUMBER SEARCH
// Removed accounts are hidden from the list; the admin finds one by its number
// and restores it (is_removed = false).
// ============================================================
bot.callbackQuery(/^admin_account_rmc_(\d+)$/, async (ctx) => {
  const admin = await getCurrentAdmin(ctx);
  if (!admin) return;
  await answerCallback(ctx);
  const id = Number(ctx.match[1]);
  try {
    const acc = await db.getPaymentAccountByIdForAdmin(id);
    if (!acc) return respond("reply", ctx, "❌ Payment account not found.");
    await respond("edit", ctx, 
      `🗑 <b>Remove this account?</b>\n\n<b>${htmlEsc(acc.account_name)}</b>\n<code>${htmlEsc(displayAccountNumber(acc.account_number))}</code>\n\n` +
      `It will disappear from the list and players will no longer see it. You can bring it back later with <b>Restore a removed account</b> by searching its number.`,
      {
        parse_mode: "HTML",
        reply_markup: {
          inline_keyboard: [
            [{ text: "🗑 Yes, remove", callback_data: `admin_account_remove_${id}_1` }],
            [{ text: "↩️ Cancel", callback_data: "admin_accounts" }]
          ]
        }
      }
    );
  } catch (err) {
    console.error("account remove confirm error:", err);
    await respond("reply", ctx, "❌ Something went wrong.");
  }
});

bot.callbackQuery("admin_account_rsearch", async (ctx) => {
  const admin = await getCurrentAdmin(ctx);
  if (!admin) return;
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);
  pendingRemovedAccountSearch.set(ctx.from.id, Date.now() + 10 * 60 * 1000);
  await respond("reply", ctx, 
    "♻️ <b>Restore a removed account</b>\n\nSend the account number (or the last digits, at least 4).",
    { parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ text: "↩️ Back", callback_data: "admin_accounts" }]] } }
  );
});

async function removedAccountSearchHook(ctx, telegramId, text) {
  const exp = pendingRemovedAccountSearch.get(telegramId);
  if (!exp) return false;
  if (Date.now() > exp || text.startsWith("/")) {
    pendingRemovedAccountSearch.delete(telegramId);
    return false;
  }
  const admin = await getCurrentAdmin(ctx);
  if (!admin) { pendingRemovedAccountSearch.delete(telegramId); return false; }
  const back = [{ text: "↩️ Back", callback_data: "admin_accounts" }];
  const rows = await db.searchRemovedPaymentAccounts(text, 5);
  if (rows === null) {
    await respond("reply", ctx, "❌ Send at least 4 digits of the account number.", { reply_markup: { inline_keyboard: [back] } });
    return true;
  }
  if (!rows.length) {
    await respond("reply", ctx, "🔎 No removed account matches that number. Try again, or go back.", { reply_markup: { inline_keyboard: [back] } });
    return true;
  }
  pendingRemovedAccountSearch.delete(telegramId);
  const kb = rows.map((r) => [{
    text: `♻️ Restore ${String(r.account_name).slice(0, 24)} · ${String(r.account_number).slice(-6)}`,
    callback_data: `admin_account_remove_${r.id}_0`
  }]);
  kb.push(back);
  const body = rows.map((r) =>
    `${r.pm_emoji || "💳"} <b>${htmlEsc(r.account_name)}</b>\n` +
    `${htmlEsc(r.pm_amharic_name || r.pm_name || "")}\n` +
    `<code>${htmlEsc(displayAccountNumber(r.account_number))}</code> · ${htmlEsc(r.balance)} ETB · ${r.is_active ? "🟢 active" : "🔴 inactive"}`
  ).join("\n\n");
  await respond("reply", ctx, `🔎 <b>Removed accounts found</b>\n\n${body}\n\nTap one to restore it.`, {
    parse_mode: "HTML", reply_markup: { inline_keyboard: kb }
  });
  return true;
}

// ============================================================
// EDIT PAYMENT ACCOUNT
// ============================================================

bot.callbackQuery(
  /^admin_account_edit_(\d+)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const accountId =
      Number(ctx.match[1]);

    try {

      const account =
        await db.getPaymentAccountByIdForAdmin(
          accountId
        );

      if (!account) {
        return respond("reply", ctx, 
          "❌ Payment account not found."
        );
      }

      pendingAdminAccountEdit[
        admin.telegram_id
      ] = {
        step: "account_name",
        accountId,

        originalName:
          account.account_name,

        originalAccountNumber:
          account.account_number,

        originalBalance:
          Number(account.balance),

        accountName:
          account.account_name,

        accountNumber:
          account.account_number,

        balance:
          Number(account.balance),

        paymentTypeName:
          account.pt_name,

        paymentTypeAmharicName:
          account.pt_amharic_name
      };

      await respond("edit", ctx, 
        "✏️ *EDIT PAYMENT ACCOUNT*\n\n" +

        `👤 Current name: *${account.account_name}*\n\n` +

        "Enter the new account name.\n" +
        "Or press *Keep Current* to leave it unchanged.",

        {
          parse_mode: "Markdown",

          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "✅ Keep Current",
                  callback_data:
                    `admin_account_edit_keep_name_${accountId}`
                }
              ],
              [
                {
                  text: "❌ Cancel",
                  callback_data:
                    "admin_account_edit_cancel"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {

      console.error(
        "Edit payment account start error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not load the payment account."
      );
    }
  }
);
// ============================================================
// EDIT ACCOUNT — KEEP CURRENT (name / number / balance)
// The "✅ Keep Current" buttons keep the value and move on
// to the next step, exactly like typing the same value.
// ============================================================

function isMobileAccountEdit(edit) {
  return (
    String(edit.paymentTypeName || "").trim().toLowerCase() === "mobile" ||
    String(edit.paymentTypeAmharicName || "").trim() === "ሞባይል"
  );
}

function adminAccountEditKeyboard(keepCallback) {
  return {
    inline_keyboard: [
      [{ text: "✅ Keep Current", callback_data: keepCallback }],
      [{ text: "❌ Cancel", callback_data: "admin_account_edit_cancel" }]
    ]
  };
}

bot.callbackQuery(
  /^admin_account_edit_keep_(name|number|balance)_(\d+)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const field = ctx.match[1];
    const accountId = Number(ctx.match[2]);

    const edit =
      pendingAdminAccountEdit[
        admin.telegram_id
      ];

    // old button, or the edit was cancelled / already saved
    if (
      !edit ||
      Number(edit.accountId) !== accountId
    ) {
      return respond("reply", ctx,
        "⚠️ This edit has expired. Please press ✏️ Edit on the account again.",
        { reply_markup: { inline_keyboard: [[{ text: "↩️ Back", callback_data: "admin_accounts" }]] } }
      );
    }

    // a button from an earlier step pressed again: ignore it
    const expectedStep = {
      name: "account_name",
      number: "account_number",
      balance: "balance"
    }[field];

    if (edit.step !== expectedStep) {
      return;
    }

    try {

      if (field === "name") {

        edit.accountName = edit.originalName;
        edit.step = "account_number";

        return await respond("edit", ctx,
          "✏️ *EDIT PAYMENT ACCOUNT*\n\n" +
          `👤 Name: *${edit.accountName}* (unchanged)\n\n` +
          `📱 Current account number: \`${displayAccountNumber(edit.accountNumber)}\`\n\n` +
          (
            isMobileAccountEdit(edit)
              ? "Enter the new *mobile account number*."
              : "Enter the new *account number*."
          ) +
          "\nOr press *Keep Current* to leave it unchanged.",
          {
            parse_mode: "Markdown",
            reply_markup: adminAccountEditKeyboard(
              `admin_account_edit_keep_number_${edit.accountId}`
            )
          }
        );
      }

      if (field === "number") {

        edit.accountNumber = edit.originalAccountNumber;
        edit.step = "balance";

        return await respond("edit", ctx,
          "✏️ *EDIT PAYMENT ACCOUNT*\n\n" +
          `👤 Name: *${edit.accountName}*\n` +
          `📱 Account: \`${displayAccountNumber(edit.accountNumber)}\` (unchanged)\n\n` +
          `💰 Current balance: *${edit.balance} ETB*\n\n` +
          "Enter the new balance in ETB.\n" +
          "Or press *Keep Current* to leave it unchanged.",
          {
            parse_mode: "Markdown",
            reply_markup: adminAccountEditKeyboard(
              `admin_account_edit_keep_balance_${edit.accountId}`
            )
          }
        );
      }

      // balance
      edit.balance = edit.originalBalance;
      edit.step = "confirm";

      return await showAdminAccountEditConfirmation(
        ctx,
        edit
      );

    } catch (err) {

      console.error(
        "Edit payment account keep current error:",
        err
      );

      return respond("reply", ctx,
        "❌ Something went wrong. Please try again."
      );
    }
  }
);

// ============================================================
// EDIT ACCOUNT — CANCEL
// ============================================================

bot.callbackQuery(
  "admin_account_edit_cancel",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    delete pendingAdminAccountEdit[
      admin.telegram_id
    ];

    await showAdminAccounts(ctx);
  }
);

// ============================================================
// EDIT ACCOUNT — CONFIRMATION SCREEN
// ============================================================

async function showAdminAccountEditConfirmation(
  ctx,
  pending
) {

  await respond("edit", ctx, 

    "✏️ *CONFIRM ACCOUNT CHANGES*\n\n" +

    `👤 Name:\n*${pending.accountName}*\n\n` +

    `📱 Account Number:\n\`${displayAccountNumber(pending.accountNumber)}\`\n\n` +

    `💰 Balance:\n*${pending.balance} ETB*\n\n` +

    "Are these changes correct?",

    {
      parse_mode: "Markdown",

      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "✅ Save Changes",
              callback_data:
                `admin_account_edit_save_${pending.accountId}`
            }
          ],
          [
            {
              text: "❌ Cancel",
              callback_data:
                "admin_account_edit_cancel"
            }
          ]
        ]
      }
    }
  );
}
// ============================================================
// EDIT ACCOUNT — SAVE
// ============================================================

bot.callbackQuery(
  /^admin_account_edit_save_(\d+)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(
      ctx,
      "Saving changes..."
    );

    const accountId =
      Number(ctx.match[1]);

    const pending =
      pendingAdminAccountEdit[
        admin.telegram_id
      ];

    if (!pending) {
      return respond("reply", ctx, 
        "❌ The edit session has expired. Please try again."
      );
    }

    if (
      Number(pending.accountId) !==
      accountId
    ) {
      return respond("reply", ctx, 
        "❌ Invalid edit session."
      );
    }

    try {

      const result =
        await db.updatePaymentAccount(
          accountId,
          pending.accountName,
          pending.accountNumber,
          pending.balance
        );

      if (!result) {
        return respond("reply", ctx, 
          "❌ Payment account not found or could not be updated."
        );
      }

      delete pendingAdminAccountEdit[
        admin.telegram_id
      ];

      await respond("edit", ctx, 
        "✅ *PAYMENT ACCOUNT UPDATED*\n\n" +

        `👤 Name: *${result.account_name}*\n` +
        `📱 Account: \`${displayAccountNumber(result.account_number)}\`\n` +
        `💰 Balance: *${result.balance} ETB*\n\n` +

        "The account has been updated successfully.",

        {
          parse_mode: "Markdown",

          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "💳 Accounts",
                  callback_data:
                    "admin_accounts"
                }
              ],
              [
                {
                  text: "🏠 Home",
                  callback_data:
                    "admin_home"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {

      console.error(
        "Update payment account error:",
        err
      );

      await respond("reply", ctx, 
        `❌ ${err.message || "Could not update the payment account."}`
      );
    }
  }
);
// ============================================================
// EDIT ACCOUNT — TEXT INPUT
// ============================================================


bot.callbackQuery("user_reactivate", async (ctx) => {
  await answerCallback(ctx);
  const telegramId = ctx.from.id;
  try {
    const existing = await db.getUserByTelegramIdIncludingInactive(telegramId);
    if (!existing) return respond("reply", ctx, "❌ Account not found. Send /start to register.");
    if (existing.is_blocked === true) return respond("reply", ctx, "🚫 Your account has been blocked. Please contact support.");
    if (existing.is_active !== false) {
      return showHome(ctx, existing);
    }
    const reactivated = await db.reactivateUserByTelegramId(telegramId);
    if (!reactivated) return respond("reply", ctx, "❌ Could not reactivate your account.");
    try {
      await respond("edit", ctx, 
        tr(await getLang(telegramId), "reactivated"),
        { parse_mode: "Markdown" }
      );
    } catch (_) {}
    return await showHome(ctx, reactivated);
  } catch (err) {
    console.error("Reactivate error:", err);
    await respond("reply", ctx, await T(ctx, "err_generic"));
  }
});

// ============================================================
// /START
// ============================================================

bot.command(
  "start",
  async (ctx) => {

    const telegramId =
      ctx.from.id;

    const firstName =
      ctx.from.first_name ||
      "Player";


    clearPendingState(
      telegramId
    );   


    try {

      const existing =  await db.getUserByTelegramIdIncludingInactive(telegramId);

if (existing) {

  // Banned users should remain blocked
  if (existing.is_blocked === true) {

   return respond("reply", ctx, 
    tr(await getLang(telegramId), "reg_blocked")
  );

  }

  // Paused account: the user must tap Reactivate (a bare /start - e.g. Telegram's
  // automatic Start button after un-blocking the bot - must not silently turn messages back on)
  if (existing.is_active === false) {

    const lang = await getLang(telegramId);
    return await respond("reply", ctx, 
      tr(lang, "paused_start"),
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [[
            { text: tr(lang, "btn_reactivate"), callback_data: "user_reactivate" }
          ]]
        }
      }
    );
  }

  // the player tapped their name on the Statistics screen (link ?start=chname)
  if (String(ctx.match || "").trim() === NAME_CHANGE_PAYLOAD) {
    return await askNameChange(ctx, existing);
  }

  return await showHome(
    ctx,
    existing,
    { photo: true }
  );
}


      // ------------------------------------------------------
      // New user: straight to the contact button (name comes from the Telegram profile)
      // ------------------------------------------------------
      return await askForContact(ctx);

    } catch (err) {

      console.error(
        "Start error:",
        err
      );

      await respond("reply", ctx, 
        await T(ctx, "err_generic")
      );

    }

  }
);





// ============================================================
// REGISTRATION CONTACT
// ============================================================

bot.on("message:contact", async (ctx) => {
  const telegramId = ctx.from.id;
  const contact = ctx.message.contact;
  const lang = langHint(ctx);

  // only the number the button shares counts: it always carries the sender's own Telegram id
  if (!contact.user_id || contact.user_id !== telegramId) {
    return respond("reply", ctx, tr(lang, "reg_own_only"), { reply_markup: contactKeyboard(lang) });
  }

  try {
    const existing = await db.getUserByTelegramIdIncludingInactive(telegramId);
    if (existing) {                                   // already registered: just show the menu
      if (existing.is_blocked === true) return respond("reply", ctx, tr(lang, "reg_blocked"), { reply_markup: { remove_keyboard: true } });
      if (existing.is_active === false) return respond("reply", ctx, tr(lang, "paused_start"), { parse_mode: "Markdown", reply_markup: { remove_keyboard: true } });
      return await showHome(ctx, existing);
    }

    const phone = contact.phone_number;
    const result = await db.registerUser(telegramId, telegramDisplayName(ctx.from), phone, ctx.from?.username || null);

    if (result.status === "banned") {
      return respond("reply", ctx, tr(lang, "reg_blocked"), { reply_markup: { remove_keyboard: true } });
    }

    const user = result.user;
    clearPendingState(telegramId);

        await respond("reply", ctx, 
      tr(lang, "reg_done", mdEsc(user.name), displayAccountNumber(phone)),
      { parse_mode: "Markdown", reply_markup: { remove_keyboard: true } }
    );

    // sign-up bonus: only for a brand-new account (not for someone who reconnects an old one), sent right away
    if (result.status === "new") {
      alertNewUser(telegramId, user, ctx.from?.username || null);   // 👤 new user alert (if ON)
      const gift = await db.awardSignupBonus(user.id);
      if (gift.awarded) {
        await respond("reply", ctx, tr(lang, "signup_bonus", gift.amount), { parse_mode: "Markdown" });
      }
    }

    await showHome(ctx, user, { photo: true });

  } catch (err) {
    console.error("Registration error:", err);
    if (/Invalid (Ethiopian )?phone number/i.test(err.message || "")) {
      return respond("reply", ctx, tr(lang, "reg_phone_invalid"), { reply_markup: contactKeyboard(lang) });
    }
    return respond("reply", ctx, tr(lang, "reg_failed"));
  }
});



// ============================================================
// BALANCE
// ============================================================

async function showBalance(
  ctx
) {

  const userwallets =
    await db.getUserWalletBalances(
      ctx.from.id
    );
  

  if (!userwallets) {

    return respond("reply", ctx, 
      await T(ctx, "start_first")
    );

  }


 /* await respond("reply", ctx, 

    `Main Wallet: *${userwallets.main_balance} ETB*\n\n` + 
    `Play Wallet: *${userwallets.play_balance} ETB*\n\n` + 
    `Bonus Wallet: *${userwallets.bonus_balance} ETB*\n\n` + 
    `Total Balance: *${userwallets.total_balance} ETB*\n\n`,

    {

      parse_mode:
        "Markdown"

    }

  );*/

  const text = await T(ctx, "balance_text", { ...userwallets, phone: displayAccountNumber(userwallets.phone) });

  await respond("reply", ctx, text, {
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: await T(ctx, "balance_btn_deposit"),
            callback_data: "user_deposit"
          },
          {
            text: await T(ctx, "balance_btn_withdraw"),
            callback_data: "user_withdraw"
          }
        ]
      ]
    }
  });

}


bot.command("balance",showBalance);
bot.command("deposit",showDeposit);
bot.command("withdraw",showWithdrawal);
bot.command("transfer",showTransfer);
bot.command("support",showSupport);
bot.command("statistics", async (ctx) => { clearPendingState(ctx.from.id); await showUserStatistics(ctx); });   // same screen as the Statistics button

// /language and /pause: the same screens as the Language and Pause buttons of the home menu, as commands
async function showLanguageCommand(ctx) {
  try {
    const lang = await getLang(ctx.from.id);
    await respond("reply", ctx, tr(lang, "lang_title"), {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          ...languageButtons(lang),
          [{ text: tr(lang, "btn_home"), callback_data: "user_home" }]
        ]
      }
    });
  } catch (err) {
    console.error("/language error:", err);
  }
}
async function showPauseCommand(ctx) {
  try {
    clearPendingState(ctx.from.id);
    const lang = await getLang(ctx.from.id);
    const user = await db.getUserByTelegramId(ctx.from.id);
    if (!user) return await respond("reply", ctx, await T(ctx, "start_first"));
    await respond("reply", ctx, tr(lang, "pause_confirm"), {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [[
          { text: tr(lang, "yes"), callback_data: "user_confirm_delete" },
          { text: tr(lang, "no"), callback_data: "user_cancel_delete" }
        ]]
      }
    });
  } catch (err) {
    console.error("/pause error:", err);
  }
}
bot.command("language", showLanguageCommand);
bot.command("pause", showPauseCommand);


bot.hears("balance", showBalance);
bot.hears("💰 Balance", showBalance);
bot.hears("deposit", showDeposit);
bot.hears("deposit", showDeposit);
bot.hears("withdraw", showWithdrawal);
bot.hears("🏧 Withdraw", showWithdrawal);
bot.hears("Transfer", showTransfer);
bot.hears("🏧 Transfer", showTransfer);
bot.hears("support", showSupport);
bot.hears("support", showSupport);
bot.hears("🎮 Play", showPlay);
bot.hears("🎮 Play", showPlay);

bot.callbackQuery(
  "user_balance",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    await showBalance(ctx);
  }
);

// ============================================================
// TRANSFER
// ============================================================

// ============================================================
// TRANSFER HELPERS
// ============================================================

async function notifyTransferReceiver({
  receiverTelegramId,
  senderName,
  senderPhone,
  amount,
  walletType,
  transactionId
}) {
  if (!receiverTelegramId) {
    console.warn(
      "Transfer succeeded but receiver has no Telegram ID:",
      transactionId
    );

    return false;
  }

  const rLang = await getLang(receiverTelegramId);

  const message = tr(rLang, "tr_received", {
    amount: formatTransferAmount(amount),
    walletName: getWalletDisplayName(walletType, rLang),
    senderName, senderPhone: displayAccountNumber(senderPhone), transactionId
  });

  try {

    await respond("send", 
      receiverTelegramId,
      message,
      {
        parse_mode: "Markdown"
      }
    );

    console.log(
      `Transfer notification sent to receiver ${receiverTelegramId}`
    );

    return true;

  } catch (err) {

    /*
     * IMPORTANT:
     *
     * The transfer has already succeeded.
     * Never throw this error back into the
     * transfer transaction and never reverse
     * the wallet transfer because Telegram
     * notification failed.
     */
    console.error(
      "Failed to notify transfer receiver:",
      err
    );

    return false;
  }
}

const TRANSFER_SESSION_TIMEOUT = 10 * 60 * 1000; // 10 minutes

const TRANSFER_STATES = {
  CHOOSE_WALLET: "choose_wallet",
  ENTER_PHONE: "enter_phone",
  CONFIRM_RECIPIENT: "confirm_recipient",
  ENTER_AMOUNT: "enter_amount",
  CONFIRM_TRANSFER: "confirm_transfer"
};

function createTransferState(telegramId, walletType = null) {
  const state = {
    state: walletType
      ? TRANSFER_STATES.ENTER_PHONE
      : TRANSFER_STATES.CHOOSE_WALLET,

    walletType,

    receiverPhone: null,
    receiverUserId: null,
    receiverName: null,
    receiverTelegramId: null,

    amount: null,

    limits: null,

    idempotencyKey: null,

    createdAt: Date.now(),
    expiresAt: Date.now() + TRANSFER_SESSION_TIMEOUT
  };

  pendingTransfer[telegramId] = state;

  return state;
}

function getTransferState(telegramId) {
  const state = pendingTransfer[telegramId];

  if (!state) {
    return null;
  }

  if (
    state.expiresAt &&
    Date.now() > state.expiresAt
  ) {
    delete pendingTransfer[telegramId];
    return null;
  }

  return state;
}

function refreshTransferExpiry(state) {
  if (!state) {
    return;
  }

  state.expiresAt =
    Date.now() + TRANSFER_SESSION_TIMEOUT;
}

function generateTransferIdempotencyKey(
  telegramId,
  walletType
) {
  return [
    "telegram-transfer",
    telegramId,
    walletType,
    Date.now(),
    Math.random()
      .toString(36)
      .substring(2, 10)
  ].join("-");
}

function formatTransferAmount(amount) {
  const n = Number(amount);

  if (!Number.isFinite(n)) {
    return "0.00";
  }

  return n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function getWalletDisplayName(walletType, lang) {
  if (walletType === "main") {
    return tr(lang, "tr_wallet_main");
  }

  if (walletType === "play") {
    return tr(lang, "tr_wallet_play");
  }

  return tr(lang, "tr_wallet");
}

function getTransferWalletKeyboard(lang) {
  return {
    inline_keyboard: [
      [
        {
          text: tr(lang, "tr_wallet_main"),
          callback_data: "transfer_wallet_main"
        },
        {
          text: tr(lang, "tr_wallet_play"),
          callback_data: "transfer_wallet_play"
        }
      ],
      [
        {
          text: tr(lang, "btn_cancel"),
          callback_data: "transfer_cancel"
        }
      ]
    ]
  };
}

function getTransferRecipientKeyboard(lang) {
  return {
    inline_keyboard: [
      [
        {
          text: tr(lang, "tr_btn_continue"),
          callback_data: "transfer_recipient_confirm"
        },
        {
          text: tr(lang, "btn_cancel"),
          callback_data: "transfer_cancel"
        }
      ]
    ]
  };
}

function getTransferConfirmationKeyboard(lang) {
  return {
    inline_keyboard: [
      [
        {
          text: tr(lang, "tr_btn_confirm"),
          callback_data: "transfer_confirm"
        }
      ],
      [
        {
          text: tr(lang, "tr_btn_change"),
          callback_data: "transfer_change_amount"
        }
      ],
      [
        {
          text: tr(lang, "btn_cancel"),
          callback_data: "transfer_cancel"
        }
      ]
    ]
  };
}

function getTransferCancelKeyboard(lang) {
  return {
    inline_keyboard: [
      [
        {
          text: tr(lang, "btn_home"),
          callback_data: "user_home"
        }
      ]
    ]
  };
}




// ============================================================
// DEPOSIT
// ============================================================

async function showDeposit(
  ctx
) {

  const user =
    await db.getUserByTelegramId(
      ctx.from.id
    );


  if (!user) {

    return respond("reply", ctx, 
      await T(ctx, "start_first")
    );

  }


  // admin restriction (this user, or deposits paused for everyone)
  if (await replyIfFeatureBlocked(ctx, user, "deposit", await getLang(ctx.from.id))) return;


  const paymentmethods =
    await db.getPaymentMethods();


  const paymentmethodtypes =
    await db.getPaymentMethodTypes();


  if (
    !paymentmethodtypes ||
    paymentmethodtypes.length === 0 ||
    !paymentmethods ||
    paymentmethods.length === 0
  ) {

    return respond("reply", ctx, 
      await T(ctx, "dep_no_methods")
    );

  }


  const lang = await getLang(ctx.from.id);

  const mes = tr(lang, "dep_intro",
    paymentmethods.length,
    paymentmethodtypes.map(type => pmTypeName(type, lang))
  );


  const buttons =
    paymentmethods.map(
      pm => [

        {

          text:
            `${pm.emoji} ${pmName(pm, lang)}`,

          callback_data:
            `payment_${pm.id}`

        }

      ]
    );


  buttons.push([

    {

      text:
        tr(lang, "btn_cancel"),

      callback_data:
        "user_cancel_deposit"

    }

  ]);


  await respond("reply", ctx, 
    mes,
    {

      parse_mode:
        "Markdown",

      reply_markup: {

        inline_keyboard:
          buttons

      }

    }
  );

}


bot.command(
  "deposit",
  showDeposit
);




bot.callbackQuery("user_deposit", async (ctx) => 
  {
      await answerCallback(ctx);
      clearPendingState(ctx.from.id);
      await showDeposit(ctx);
  });


// ============================================================
// TRANSFER — OPEN
// ============================================================
async function showTransfer(ctx) {
  const telegramId = ctx.from.id;

  try {
    const user =
      await db.getUserByTelegramId(
        telegramId
      );

    if (!user) {
      await respond("reply", ctx, 
        await T(ctx, "start_first")
      );
      return;
    }

    const lang = await getLang(telegramId);

    if (
      user.is_active !== true ||
      user.is_blocked === true
    ) {
      await respond("reply", ctx, 
        tr(lang, "tr_not_eligible")
      );
      return;
    }

    // both wallets restricted (or transfers paused): say so instead of showing the wallet choice
    {
      const mainOff = await featureBlockedText(user, "transfer_main", lang);
      const playOff = await featureBlockedText(user, "transfer_play", lang);
      if (mainOff && playOff) {
        await respond("reply", ctx, mainOff);
        return;
      }
    }

    /*
     * Clear any previous transfer session.
     */
    clearPendingState(
      telegramId
    );

    /*
     * Create a fresh transfer session.
     */
    createTransferState(
      telegramId
    );

    /*
     * Display transfer wallet selection.
     */
    await respond("edit", ctx, 
      tr(lang, "tr_menu"),
      {
        parse_mode: "Markdown",
        reply_markup:
          getTransferWalletKeyboard(lang)
      }
    );

  } catch (err) {

    console.error(
      "Open transfer error:",
      err
    );

    console.error(
      err?.stack
    );

    /*
     * Don't send another message if Telegram
     * already successfully edited the menu.
     */
    try {
      await respond("reply", ctx, 
        await T(ctx, "tr_start_fail")
      );
    } catch (replyError) {
      console.error(
        "Transfer error reply failed:",
        replyError
      );
    }
  }
}



bot.callbackQuery(
  "user_transfer",
  async (ctx) => {
    await answerCallback(ctx);
    await showTransfer(ctx);
  }
);

// ============================================================
// TRANSFER — SELECT WALLET
// ============================================================

async function startTransferWalletSelection(ctx, walletType) {
  const telegramId = ctx.from.id;

  try {
    const user = await db.getUserByTelegramId(telegramId);

    if (!user) {
      await respond("reply", ctx, 
        await T(ctx, "start_first")
      );
      return;
    }

    const lang = await getLang(telegramId);

    if (
      user.is_active !== true ||
      user.is_blocked === true ||
      user.is_banned === true
    ) {
      await respond("reply", ctx, 
        tr(lang, "tr_not_eligible")
      );
      return;
    }

    // admin restriction for sending from this wallet
    if (await replyIfFeatureBlocked(ctx, user, "transfer_" + walletType, lang)) return;

    const limits = await db.getTransferLimits(
      user.id,
      walletType
    );

    if (!limits) {
      await respond("reply", ctx, 
        tr(lang, "tr_limits_fail")
      );
      return;
    }

    // ========================================================
    // Current wallet balance
    // ========================================================

    const balance = Number(
      limits.balance || 0
    );

    // ========================================================
    // Minimum amount allowed for one transfer
    // ========================================================

    const minimum = Number(
      limits.minimum_transfer_amount || 0
    );

    // ========================================================
    // Maximum amount allowed for ONE transfer
    // ========================================================

    const maximum =
      limits.maximum_transfer_amount === null ||
      limits.maximum_transfer_amount === undefined
        ? null
        : Number(
            limits.maximum_transfer_amount
          );

    // ========================================================
    // Minimum balance that MUST remain in sender wallet
    // ========================================================

    const minimumRemaining = Number(
      limits.minimum_remaining_balance || 0
    );

    // ========================================================
    // Maximum user can actually transfer RIGHT NOW
    //
    // This should already be calculated by PostgreSQL.
    // We calculate a fallback here as an extra safety measure.
    // ========================================================

    let maximumTransferable;

    if (
      limits.maximum_transferable_now !== null &&
      limits.maximum_transferable_now !== undefined
    ) {
      maximumTransferable = Number(
        limits.maximum_transferable_now
      );
    } else {

      const balanceAvailableAfterMinimum =
        Math.max(
          balance - minimumRemaining,
          0
        );

      maximumTransferable =
        maximum === null
          ? balanceAvailableAfterMinimum
          : Math.min(
              balanceAvailableAfterMinimum,
              maximum
            );
    }

    maximumTransferable = Math.max(
      Number(maximumTransferable) || 0,
      0
    );

    // ========================================================
    // Check whether the user can make the minimum transfer
    // while keeping the required minimum remaining balance.
    // ========================================================

    if (
      balance < minimum ||
      maximumTransferable < minimum
    ) {
      delete pendingTransfer[telegramId];

      await respond("edit", ctx, 
        `${getWalletDisplayName(walletType, lang)}\n\n` +
        tr(lang, "tr_limits_block", formatTransferAmount(balance), formatTransferAmount(minimum), formatTransferAmount(minimumRemaining), formatTransferAmount(maximumTransferable)) +
        `\n\n` + tr(lang, "tr_not_enough_min"),
        {
          parse_mode: "Markdown",
          reply_markup: getTransferCancelKeyboard(lang)
        }
      );

      return;
    }

    /*
     * Create the transfer session only after all
     * preliminary checks have succeeded.
     */

    const state = createTransferState(
      telegramId,
      walletType
    );

    state.limits = limits;

    // Store the calculated value as well.
    state.limits.maximum_transferable_now =
      maximumTransferable;

    refreshTransferExpiry(state);

    // ========================================================
    // Build transfer information message
    // ========================================================

    let message =
      `${getWalletDisplayName(walletType, lang)}\n\n` +
      tr(lang, "tr_limits_now", formatTransferAmount(balance), formatTransferAmount(minimum), formatTransferAmount(minimumRemaining), formatTransferAmount(maximumTransferable)) + "\n";

    // ========================================================
    // Maximum per-transfer rule
    // ========================================================

    if (maximum !== null) {
      message +=
        tr(lang, "tr_max_per", formatTransferAmount(maximum)) + "\n";
    }

    // ========================================================
    // Daily remaining transfer count
    // ========================================================

    if (
      limits.daily &&
      limits.daily.remaining_count !== null &&
      limits.daily.remaining_count !== undefined
    ) {
      message +=
        "\n" + tr(lang, "tr_daily_count", limits.daily.remaining_count);
    }

    // ========================================================
    // Daily remaining amount
    // ========================================================

    if (
      limits.daily &&
      limits.daily.remaining_amount !== null &&
      limits.daily.remaining_amount !== undefined
    ) {
      message +=
        "\n" + tr(lang, "tr_daily_amount", formatTransferAmount(limits.daily.remaining_amount));
    }

    // ========================================================
    // Ask for recipient phone
    // ========================================================

    message += "\n\n" + tr(lang, "tr_ask_phone");

    /*
     * Update the original menu message.
     */

    await respond("edit", ctx, 
      message,
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [
                            {
                text: tr(lang, "btn_cancel"),
                callback_data: "transfer_cancel"
              }
            ]
          ]
        }
      }
    );
  } catch (err) {
    console.error(
      "Transfer wallet selection error:",
      err
    );

    console.error(
      err?.stack
    );

    /*
     * Don't send a second error message if the
     * original callback message was already edited.
     */
  }
}

bot.callbackQuery(
  "transfer_wallet_main",
  async (ctx) => {
    await answerCallback(ctx);

    await startTransferWalletSelection(
      ctx,
      "main"
    );
  }
);


bot.callbackQuery(
  "transfer_wallet_play",
  async (ctx) => {
    await answerCallback(ctx);

    await startTransferWalletSelection(
      ctx,
      "play"
    );
  }
);

// ============================================================
// TRANSFER — CONFIRM RECIPIENT
// ============================================================

bot.callbackQuery(
  "transfer_recipient_confirm",
  async (ctx) => {

    await answerCallback(ctx);

    const telegramId =
      ctx.from.id;

    const state =
      getTransferState(
        telegramId
      );

    if (!state) {
      return respond("reply", ctx, 
        await T(ctx, "tr_expired")
      );
    }

    if (
      state.state !==
      TRANSFER_STATES.CONFIRM_RECIPIENT
    ) {
      return;
    }

    refreshTransferExpiry(state);

    state.state =
      TRANSFER_STATES.ENTER_AMOUNT;

    const limits =
      state.limits;

    const lang = await getLang(telegramId);

    let message =
      tr(lang, "tr_recipient_head", getWalletDisplayName(state.walletType, lang), state.receiverName, displayAccountNumber(state.receiverPhone)) +
      `💰 ${tr(lang, "tr_l_available")}: *${formatTransferAmount(limits.balance)}*\n` +
      `📌 ${tr(lang, "tr_l_min")}: *${formatTransferAmount(limits.minimum_transfer_amount)}*\n`;

    if (
      limits.maximum_transfer_amount !== null &&
      limits.maximum_transfer_amount !== undefined
    ) {
      message += tr(lang, "tr_max_per", formatTransferAmount(limits.maximum_transfer_amount)) + "\n";
    }

    message += "\n" + tr(lang, "tr_ask_amount");

    await respond("edit", ctx, 
      message,
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: tr(lang, "btn_cancel"),
                callback_data:
                  "transfer_cancel"
              }
            ]
          ]
        }
      }
    );
  }
);

// ============================================================
// TRANSFER — CHANGE AMOUNT
// ============================================================

bot.callbackQuery(
  "transfer_change_amount",
  async (ctx) => {

    await answerCallback(ctx);

    const telegramId =
      ctx.from.id;

    const state =
      getTransferState(
        telegramId
      );

    if (!state) {
      return respond("reply", ctx, 
        await T(ctx, "tr_expired")
      );
    }

    refreshTransferExpiry(state);

    state.amount = null;
    state.state =
      TRANSFER_STATES.ENTER_AMOUNT;

    const lang = await getLang(telegramId);

    await respond("edit", ctx, 
      tr(lang, "tr_change_text", state.receiverName, displayAccountNumber(state.receiverPhone), getWalletDisplayName(state.walletType, lang), formatTransferAmount(state.limits.balance), formatTransferAmount(state.limits.minimum_transfer_amount),
        (state.limits.maximum_transfer_amount !== null && state.limits.maximum_transfer_amount !== undefined) ? formatTransferAmount(state.limits.maximum_transfer_amount) : null),
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: tr(lang, "btn_cancel"),
                callback_data:
                  "transfer_cancel"
              }
            ]
          ]
        }
      }
    );
  }
);

// ============================================================
// TRANSFER — RETRY AMOUNT
// ============================================================

bot.callbackQuery(
  "transfer_retry_amount",
  async (ctx) => {

    await answerCallback(ctx);

    const telegramId =
      ctx.from.id;

    const state =
      getTransferState(
        telegramId
      );
    const lang = await getLang(telegramId);

    if (!state) {
      return respond("reply", ctx, 
        await T(ctx, "tr_expired")
      );
    }

    try {

      // --------------------------------------------------------
      // Reload current transfer limits from database
      // --------------------------------------------------------

      const user =
        await db.getUserByTelegramId(
          telegramId
        );

      if (!user) {
        clearPendingState(telegramId);

        return respond("reply", ctx, 
          await T(ctx, "start_first")
        );
      }

      if (
        user.is_active !== true ||
        user.is_blocked === true ||
        user.is_banned === true
      ) {
        clearPendingState(telegramId);

        return respond("reply", ctx, 
          tr(lang, "tr_not_eligible")
        );
      }

      const limits =
        await db.getTransferLimits(
          user.id,
          state.walletType
        );

      if (!limits) {
        return respond("reply", ctx, 
          tr(lang, "tr_limits_fail_retry")
        );
      }

      // --------------------------------------------------------
      // Update state with fresh limits
      // --------------------------------------------------------

      state.limits = limits;
      state.amount = null;
      state.idempotencyKey = null;
      state.state =
        TRANSFER_STATES.ENTER_AMOUNT;

      refreshTransferExpiry(state);

      // --------------------------------------------------------
      // Calculate maximum transferable now
      // --------------------------------------------------------

      const balance =
        Number(
          limits.balance || 0
        );

      const minimum =
        Number(
          limits.minimum_transfer_amount || 0
        );

      const minimumRemaining =
        Number(
          limits.minimum_remaining_balance || 0
        );

      const maximum =
        limits.maximum_transfer_amount === null ||
        limits.maximum_transfer_amount === undefined
          ? null
          : Number(
              limits.maximum_transfer_amount
            );

      let maximumTransferable;

      if (
        limits.maximum_transferable_now !== null &&
        limits.maximum_transferable_now !== undefined
      ) {
        maximumTransferable =
          Number(
            limits.maximum_transferable_now
          );
      } else {

        const balanceAvailableAfterMinimum =
          Math.max(
            balance - minimumRemaining,
            0
          );

        maximumTransferable =
          maximum === null
            ? balanceAvailableAfterMinimum
            : Math.min(
                balanceAvailableAfterMinimum,
                maximum
              );
      }

      maximumTransferable =
        Math.max(
          Number(maximumTransferable) || 0,
          0
        );

      state.limits.maximum_transferable_now =
        maximumTransferable;

      // --------------------------------------------------------
      // Make sure minimum transfer is still possible
      // --------------------------------------------------------

      if (
        balance < minimum ||
        maximumTransferable < minimum
      ) {

        return respond("edit", ctx, 
          `${getWalletDisplayName(state.walletType, lang)}\n\n` +
          tr(lang, "tr_limits_block", formatTransferAmount(balance), formatTransferAmount(minimum), formatTransferAmount(minimumRemaining), formatTransferAmount(maximumTransferable)) +
          `\n\n` + tr(lang, "tr_cannot_min"),
          {
            parse_mode: "Markdown",
            reply_markup: getTransferCancelKeyboard(lang)
          }
        );
      }

      // --------------------------------------------------------
      // Show amount entry screen
      // --------------------------------------------------------

      let message =
        tr(lang, "tr_retry_text", state.receiverName, displayAccountNumber(state.receiverPhone), getWalletDisplayName(state.walletType, lang),
          formatTransferAmount(balance), formatTransferAmount(minimumRemaining), formatTransferAmount(minimum), formatTransferAmount(maximumTransferable),
          maximum !== null ? formatTransferAmount(maximum) : null);

      await respond("edit", ctx, 
        message,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: tr(lang, "btn_cancel"),
                  callback_data:
                    "transfer_cancel"
                }
              ]
            ]
          }
        }
      );

    } catch (err) {

      console.error(
        "Transfer retry amount error:",
        err
      );

      console.error(
        err?.stack
      );

      try {
        await respond("reply", ctx, 
          "❌ Unable to reload the transfer limits. Please try again."
        );
      } catch (replyError) {
        console.error(
          "Transfer retry error reply failed:",
          replyError
        );
      }
    }
  }
);

// ============================================================
// TRANSFER — FINAL CONFIRMATION
// ============================================================

bot.callbackQuery(
  "transfer_confirm",
  async (ctx) => {

    await answerCallback(ctx);

    const telegramId =
      ctx.from.id;

    const state =
      getTransferState(
        telegramId
      );

    if (!state) {
      return respond("reply", ctx, 
        await T(ctx, "tr_expired")
      );
    }

    if (
      state.state !==
      TRANSFER_STATES.CONFIRM_TRANSFER
    ) {
      return;
    }

    refreshTransferExpiry(state);

    const lang = await getLang(telegramId);

    if (
      !state.receiverPhone ||
      !state.walletType ||
      !state.amount
    ) {
      delete pendingTransfer[
        telegramId
      ];

      return respond("reply", ctx, 
        tr(lang, "tr_incomplete")
      );
    }

    /*
     * Generate idempotency key ONCE.
     *
     * If Telegram sends the callback twice,
     * the database will safely return the same
     * transfer instead of moving money twice.
     */
    if (!state.idempotencyKey) {
      state.idempotencyKey =
        generateTransferIdempotencyKey(
          telegramId,
          state.walletType
        );
    }

    /*
     * Disable the current buttons immediately.
     */
    try {
      await respond("edit", ctx, 
        tr(lang, "tr_processing"),
        {
          parse_mode: "Markdown"
        }
      );
    } catch (err) {
      console.error(
        "Transfer processing UI error:",
        err
      );
    }

    try {

      const user =
        await db.getUserByTelegramId(
          telegramId
        );

      if (!user) {
        throw new Error(
          "Your account could not be found."
        );
      }

      /*
       * Re-check recipient immediately before money moves.
       *
       * The DB function also checks this, so this is
       * only a friendly pre-check.
       */
      const recipient =
        await db.getTransferRecipient(
          state.receiverPhone
        );

      if (!recipient) {
        throw new Error(
          "The recipient is no longer available for transfers."
        );
      }

      if (
        recipient.user_id === user.id
      ) {
        throw new Error(
          "You cannot transfer money to yourself."
        );
      }

      /*
       * FINAL DATABASE OPERATION
       */
      const result =
        await db.transferWallet(
          user.id,
          state.receiverPhone,
          state.walletType,
          state.amount,
          state.idempotencyKey,
          "Telegram wallet transfer"
        );

      if (
        !result ||
        result.success !== true
      ) {
        throw new Error(
          "The transfer could not be completed."
        );
      }
      

      /*
       * Transfer successful.
       */

      const receiverTelegramId =
  result.receiver_telegram_id ||
  state.receiverTelegramId;

await notifyTransferReceiver({
  receiverTelegramId,

  senderName:
    user.name ||
    user.full_name ||
    "",

  senderPhone:
    user.phone ||
    user.phone_number ||
    "",

  amount:
    Number(
      result.amount ||
      state.amount
    ),

  walletType:
    state.walletType,

  transactionId:
    result.transaction_id ||
    null
});
      delete pendingTransfer[
        telegramId
      ];

      const amount =
        Number(
          result.amount ||
          state.amount
        );

      let successMessage =
                tr(lang, "tr_success_head", getWalletDisplayName(state.walletType, lang), result.receiver_name || state.receiverName, displayAccountNumber(state.receiverPhone), formatTransferAmount(amount));

      if (
        result.sender_balance_after !==
        undefined
      ) {
        successMessage +=
          tr(lang, "tr_new_balance", formatTransferAmount(result.sender_balance_after));
      }

      if (
        result.transaction_id
      ) {
        successMessage +=
          tr(lang, "tr_txid", result.transaction_id);
      }

      successMessage +=
        "\n" + tr(lang, "tr_success_tail");

      await respond("reply", ctx, 
        successMessage,
        {
          parse_mode: "Markdown",
                    reply_markup:
            getTransferCancelKeyboard(lang)
        }
      );
    } catch (err) {
      console.error(
        "Wallet transfer execution error:",
        err
      );

      /*
       * Keep state only if this was a recoverable
       * validation/limit problem.
       *
       * The user can cancel or try another amount.
       */
      const message =
        String(
          err?.message || ""
        );

      let friendlyMessage =
        tr(lang, "tr_failed_head");

      if (err?.featureDisabled) {
        friendlyMessage +=
          restrictionText(err.featureDisabled.feature, err.featureDisabled.scope, lang);
      }
      else if (
        /insufficient/i.test(
          message
        )
      ) {
        friendlyMessage +=
          tr(lang, "tr_insufficient");
      }
      else if (
        /minimum/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else if (
        /maximum/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else if (
        /limit/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else if (
        /no longer available/i.test(
          message
        )
      ) {
        friendlyMessage +=
          tr(lang, "tr_recipient_gone");
      }
      else if (
        /yourself/i.test(
          message
        )
      ) {
        friendlyMessage +=
          tr(lang, "tr_self");
      }
      else if (
        /recipient/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else {
        friendlyMessage +=
          tr(lang, "tr_generic_fail");
      }

      friendlyMessage +=
        "\n\n" + tr(lang, "tr_not_deducted");

      await respond("reply", ctx, 
        friendlyMessage,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: tr(lang, "tr_btn_retry"),
                  callback_data:
                    "transfer_retry_amount"
                }
              ],
              [
                {
                  text: "❌ Cancel",
                  callback_data:
                    "transfer_cancel"
                }
              ]
            ]
          }
        }
      );
    }
  }
);

// ============================================================
// TRANSFER — FINAL CONFIRMATION
// ============================================================

bot.callbackQuery(
  "transfer_confirm",
  async (ctx) => {

    await answerCallback(ctx);

    const telegramId =
      ctx.from.id;

    const state =
      getTransferState(
        telegramId
      );

    if (!state) {
      return respond("reply", ctx, 
        await T(ctx, "tr_expired")
      );
    }

    if (
      state.state !==
      TRANSFER_STATES.CONFIRM_TRANSFER
    ) {
      return;
    }

    refreshTransferExpiry(state);

    const lang = await getLang(telegramId);

    if (
      !state.receiverPhone ||
      !state.walletType ||
      !state.amount
    ) {
      delete pendingTransfer[
        telegramId
      ];

      return respond("reply", ctx, 
        tr(lang, "tr_incomplete")
      );
    }

    /*
     * Generate idempotency key ONCE.
     *
     * If Telegram sends the callback twice,
     * the database will safely return the same
     * transfer instead of moving money twice.
     */
    if (!state.idempotencyKey) {
      state.idempotencyKey =
        generateTransferIdempotencyKey(
          telegramId,
          state.walletType
        );
    }

    /*
     * Disable the current buttons immediately.
     */
    try {
      await respond("edit", ctx, 
        tr(lang, "tr_processing"),
        {
          parse_mode: "Markdown"
        }
      );
    } catch (err) {
      console.error(
        "Transfer processing UI error:",
        err
      );
    }

    try {

      const user =
        await db.getUserByTelegramId(
          telegramId
        );

      if (!user) {
        throw new Error(
          "Your account could not be found."
        );
      }

      /*
       * Re-check recipient immediately before money moves.
       *
       * The DB function also checks this, so this is
       * only a friendly pre-check.
       */
      const recipient =
        await db.getTransferRecipient(
          state.receiverPhone
        );

      if (!recipient) {
        throw new Error(
          "The recipient is no longer available for transfers."
        );
      }

      if (
        recipient.user_id === user.id
      ) {
        throw new Error(
          "You cannot transfer money to yourself."
        );
      }

      /*
       * FINAL DATABASE OPERATION
       */
      const result =
        await db.transferWallet(
          user.id,
          state.receiverPhone,
          state.walletType,
          state.amount,
          state.idempotencyKey,
          "Telegram wallet transfer"
        );

      if (
        !result ||
        result.success !== true
      ) {
        throw new Error(
          "The transfer could not be completed."
        );
      }

      /*
       * Transfer successful.
       */
      delete pendingTransfer[
        telegramId
      ];

      const amount =
        Number(
          result.amount ||
          state.amount
        );

      let successMessage =
                tr(lang, "tr_success_head", getWalletDisplayName(state.walletType, lang), result.receiver_name || state.receiverName, displayAccountNumber(state.receiverPhone), formatTransferAmount(amount));

      if (
        result.sender_balance_after !==
        undefined
      ) {
        successMessage +=
          tr(lang, "tr_new_balance", formatTransferAmount(result.sender_balance_after));
      }

      if (
        result.transaction_id
      ) {
        successMessage +=
          tr(lang, "tr_txid", result.transaction_id);
      }

      successMessage +=
        "\n" + tr(lang, "tr_success_tail");

      await respond("reply", ctx, 
        successMessage,
        {
          parse_mode: "Markdown",
                    reply_markup:
            getTransferCancelKeyboard(lang)
        }
      );
    } catch (err) {
      console.error(
        "Wallet transfer execution error:",
        err
      );

      /*
       * Keep state only if this was a recoverable
       * validation/limit problem.
       *
       * The user can cancel or try another amount.
       */
      const message =
        String(
          err?.message || ""
        );

      let friendlyMessage =
        tr(lang, "tr_failed_head");

      if (err?.featureDisabled) {
        friendlyMessage +=
          restrictionText(err.featureDisabled.feature, err.featureDisabled.scope, lang);
      }
      else if (
        /insufficient/i.test(
          message
        )
      ) {
        friendlyMessage +=
          tr(lang, "tr_insufficient");
      }
      else if (
        /minimum/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else if (
        /maximum/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else if (
        /limit/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else if (
        /no longer available/i.test(
          message
        )
      ) {
        friendlyMessage +=
          tr(lang, "tr_recipient_gone");
      }
      else if (
        /yourself/i.test(
          message
        )
      ) {
        friendlyMessage +=
          tr(lang, "tr_self");
      }
      else if (
        /recipient/i.test(
          message
        )
      ) {
        friendlyMessage +=
          message;
      }
      else {
        friendlyMessage +=
          tr(lang, "tr_generic_fail");
      }

      friendlyMessage +=
        "\n\n" + tr(lang, "tr_not_deducted");

      await respond("reply", ctx, 
        friendlyMessage,
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: tr(lang, "tr_btn_retry"),
                  callback_data:
                    "transfer_retry_amount"
                }
              ],
              [
                {
                  text: "❌ Cancel",
                  callback_data:
                    "transfer_cancel"
                }
              ]
            ]
          }
        }
      );
    }
  }
);

// ============================================================
// TRANSFER — CANCEL
// ============================================================

bot.callbackQuery(
  "transfer_cancel",
  async (ctx) => {

    await answerCallback(ctx);

    const telegramId =
      ctx.from.id;

    delete pendingTransfer[
      telegramId
    ];

    const lang = await getLang(telegramId);

    try {

      await respond("edit", ctx, 
        tr(lang, "tr_cancelled"),
        {
          parse_mode: "Markdown",
          reply_markup:
            getTransferCancelKeyboard(lang)
        }
      );

    } catch (err) {

      await respond("reply", ctx, 
        tr(lang, "tr_cancelled"),
        {
          parse_mode: "Markdown",
          reply_markup:
            getTransferCancelKeyboard(lang)
        }
      );
    }
  }
);


// ============================================================
// PAYMENT METHOD
// ============================================================

bot.callbackQuery(/^payment_(\d+)$/, async (ctx) => 
  {
      await answerCallback(ctx);
      const lang = await getLang(ctx.from.id);
      const paymentMethodId = Number(ctx.match[1]);
      try 
      {
        const paymentMethod = await db.getPaymentMethodById(paymentMethodId);
        if (!paymentMethod) 
        {
            return respond("reply", ctx, tr(lang, "pay_method_missing"));
        }
        const paymentType = await db.getPaymentMethodTypesById(paymentMethod.type_id);
        if (!paymentType) 
        {
            return respond("reply", ctx, tr(lang, "pay_option_missing"));
        }
        const paymentaccount = await db.getPaymentAccount(paymentMethod.id);
        const depLimits = paymentaccount ? await db.getDepositLimits(paymentMethod.id, paymentaccount.id) : { min: null, max: null };
        if (paymentaccount)
        {
            pendingDeposit[ctx.from.id] = true;            
            pendingManualDepositRef.delete(String(ctx.from.id));   // a new deposit starts from the reference again
            //if (!paymentaccount) 
           // {
           //     return respond("reply", ctx, "❌ የ" + paymentMethod.amharic_Name + " አካውንት አማራጭ አልተገኘም።");
           // }          
            ctx.session.paymentMethod = { id: paymentMethod.id , name: paymentMethod.name, amharicName: paymentMethod.amharic_name};
            ctx.session.paymentType = { id: paymentType.id, name: paymentType.name, amharicName: paymentType.amharic_name};
            // the account shown to the player (a deposit admin sees it in manual mode)
            ctx.session.depositAccount = { id: paymentaccount.id, name: paymentaccount.account_name, number: paymentaccount.account_number };
            await respond("edit", ctx, 
              tr(lang, "dep_instructions", tr(lang, "dep_limit_line", depLimits.min, depLimits.max), pmName(paymentMethod, lang), paymentMethod.emoji, paymentMethod.name, displayAccountNumber(paymentaccount.account_number), accountOwnerFirstName(paymentaccount)),
              {
                  parse_mode: "Markdown"
              });
        setTimeout(async () => 
        {
            try 
            {
                  await ctx.deleteMessage();
            } 
            catch (err) 
            {
                  console.error("Could not delete message:", err);
            }
        }, 60000);
        return;
      }


      await respond("edit", ctx, 
        `${paymentMethod.emoji || "💳"} ` +
        `${pmName(paymentMethod, lang)}\n\n` +
        tr(lang, "pay_coming_soon")
      );

    } 
    catch (err) 
    {
        console.error("Payment method error:", err);
        await respond("reply", ctx, tr(lang, "pay_method_fail"));
    }

  });



// ============================================================
// CANCEL DEPOSIT
// ============================================================

bot.callbackQuery(
  "user_cancel_deposit",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);
    try {

      await respond("edit", ctx, 
        await T(ctx, "dep_cancelled")
      );

    } catch {

      await respond("reply", ctx, 
        await T(ctx, "dep_cancelled")
      );

    }

  }
);


// ============================================================
// WITHDRAWAL
// ============================================================

async function showWithdrawal(
  ctx
) {

  const telegramId =
    ctx.from.id;


  const user =
    await db.getUserByTelegramId(
      telegramId
    );


  if (!user) {

    return respond("reply", ctx, 
      await T(ctx, "start_first")
    );

  }


  // admin restriction (this user, or withdrawals paused for everyone)
  if (await replyIfFeatureBlocked(ctx, user, "withdraw", await getLang(ctx.from.id))) return;


  const walletRow = await db.getUserWalletBalances(telegramId);
  const balance =
    Number(walletRow?.main_balance || 0);


  const paymentMethods =
    await db.getPaymentMethods();


  // minimum from the admin's withdrawal rules (Rule manager -> Withdrawal rules).
  // Each method can have its own rule, so the user must reach the LOWEST minimum of the methods offered.
  const methodMins = (paymentMethods && paymentMethods.length)
    ? await Promise.all(paymentMethods.map(async (pm) => (await db.getWithdrawalLimits(pm.id)).min))
    : [(await db.getWithdrawalLimits(null)).min];
  const minWithdraw = Math.min(...methodMins);


  if (
    balance < minWithdraw
  ) {

    return respond("reply", ctx, 

      await T(ctx, "wd_low_balance", balance, minWithdraw)

    );

  }


  if (
    !paymentMethods ||
    paymentMethods.length === 0
  ) {

    return respond("reply", ctx, 
      await T(ctx, "wd_no_methods")
    );

  }


  pendingWithdrawal[
    telegramId
  ] = {

    step:
      "payment_method"

  };


  const wlang = await getLang(telegramId);

  const buttons =
    paymentMethods.map(
      pm => [

        {

          text:
            `${pm.emoji || "💳"} ${pmName(pm, wlang)}`,

          callback_data:
            `user_withdraw_method_${pm.id}`

        }

      ]
    );


  buttons.push([

    {

      text:
        tr(wlang, "btn_cancel"),

      callback_data:
        "user_cancel_withdrawal"

    }

  ]);


  await respond("reply", ctx, 

    tr(wlang, "wd_choose_method"),

    {

      parse_mode:
        "Markdown",

      reply_markup: {

        inline_keyboard:
          buttons

      }

    }

  );

}


bot.command(
  "withdraw",
  showWithdrawal
);




bot.callbackQuery(
  "user_withdraw",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    await showWithdrawal(ctx);
  }
);


// ============================================================
// WITHDRAWAL PAYMENT METHOD
// ============================================================

bot.callbackQuery(
  /^user_withdraw_method_(\d+)$/,
  async (ctx) => {

    await answerCallback(
      ctx
    );


    const telegramId =
      ctx.from.id;


    const methodId =
      Number(
        ctx.match[1]
      );


    const pending =
      pendingWithdrawal[
        telegramId
      ];


    if (!pending) {

      return respond("reply", ctx, 
        await T(ctx, "wd_expired")
      );

    }


    try {

      const paymentMethod =
        await db.getPaymentMethodById(
          methodId
        );


      if (!paymentMethod) {

        return respond("reply", ctx, 
          await T(ctx, "pay_method_missing")
        );

      }
      const paymentType = await db.getPaymentMethodTypesById(paymentMethod.type_id);
        if (!paymentType) 
        {
            return respond("reply", ctx, await T(ctx, "pay_option_missing"));
        }
      const paymentaccount = await db.getPaymentAccount(paymentMethod.id);
      //  if (paymentaccount)
        {
            
             pendingWithdrawal[telegramId] = { step: "account", paymentMethodId: methodId ,paymentMethod};
          //pendingWithdrawal[ctx.from.id] = true;
          
        
        
              await respond("edit", ctx, 
        
                await T(ctx, "wd_ask_account", pmName(paymentMethod, await getLang(telegramId))),
        
                {
        
                  parse_mode:
                    "Markdown"
        
                }
        
              );
          
        }
     // else
        {
     /* await respond("edit", ctx, 
        `${paymentMethod.emoji || "💳"} ` +
        `${paymentMethod.amharic_name}\n\n` +
        `ይህ የክፍያ መንገድ በቅርቡ ይጀምራል။`
      );*/
        }
    } catch (err) {

      console.error(
        "Withdrawal method error:",
        err
      );

      await respond("reply", ctx, 
        await T(ctx, "pay_method_fail")
      );

    }

  }
);

// ============================================================
// CANCEL WITHDRAWAL
// ============================================================

bot.callbackQuery(
  "user_cancel_withdrawal",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    try {

      await respond("edit", ctx, 
        await T(ctx, "wd_cancelled")
      );

    } catch {

      await respond("reply", ctx, 
        await T(ctx, "wd_cancelled")
      );

    }

  }
);


// ============================================================
// ADMIN — PENDING WITHDRAWALS
// PAYMENT METHOD → PAYMENT ACCOUNT → PENDING LIST
// ============================================================

async function showAdminPaymentMethods(ctx) {

  const admin = await getCurrentAdmin(ctx);

  if (!admin) {
    return;
  }

  const paymentMethods =
    await db.getPaymentMethods();

  if (
    !paymentMethods ||
    paymentMethods.length === 0
  ) {

    return respond("reply", ctx, 
      "❌ No active payment methods are available."
    );

  }

  const keyboard =
    paymentMethods.map(pm => [

      {
        text:
          `${pm.emoji || "💳"} ${pm.amharic_name || pm.name}`,

        callback_data:
          `admin_pending_method_${pm.id}`
      }

    ]);

  keyboard.push([

    {
      text:
        "🏠 Home",

      callback_data:
        "admin_home"
    }

  ]);

  await respond("reply", ctx, 

    "👑 *PENDING WITHDRAWALS*\n\n" +

    "First select the payment method you will use to process the withdrawals:",

    {

      parse_mode:
        "Markdown",

      reply_markup: {

        inline_keyboard:
          keyboard

      }

    }

  );

}


// ============================================================
// ADMIN PENDING BUTTON
// ============================================================

bot.callbackQuery(
  "admin_withdrawals",
  async (ctx) => {
    await cleanupExpiredAdminWithdrawalUI(ctx.from.id);
    const admin = await getCurrentAdminPermission(
    ctx,
    "withdrawals"
);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    // Clear previous payment account selection
    delete pendingAdminWithdrawal[
      admin.telegram_id
    ];

    try {

      await showAdminPaymentMethods(ctx);

    } catch (err) {

      console.error(
        "Admin payment method selection error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not load payment methods."
      );

    }

  }
);


// ============================================================
// ADMIN — SELECT PAYMENT METHOD
// ============================================================

bot.callbackQuery(
  /^admin_pending_method_(\d+)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const paymentMethodId =
      Number(ctx.match[1]);

    try {

      const paymentMethod =
        await db.getPaymentMethodById(
          paymentMethodId
        );

      if (!paymentMethod) {

        return respond("reply", ctx, 
          "❌ Payment method not found."
        );

      }

      const accounts =
        await db.getPaymentAccountsByMethod(
          paymentMethodId
        );

      if (
        !accounts ||
        accounts.length === 0
      ) {

        return respond("reply", ctx, 

          "❌ No active payment accounts are available for " +
          `${paymentMethod.amharic_name || paymentMethod.name}.`

        );

      }

      const keyboard =
        accounts.map(account => [

          {
            text:
              `${displayAccountNumber(account.account_number)} — ` +
              `${account.balance || ""}`,

            callback_data:
              `admin_pending_account_${account.id}`
          }

        ]);

      keyboard.push([

        {
          text:
            "⬅️ Back",

          callback_data:
            "admin_withdrawals"
        }

      ]);

      await respond("edit", ctx, 

        "👑 *SELECT PAYMENT ACCOUNT*\n\n" +

        `💳 Payment method: *${
          paymentMethod.amharic_name ||
          paymentMethod.name
        }*\n\n` +

        "Select the account that will be used to pay the approved withdrawals:",

        {

          parse_mode:
            "Markdown",

          reply_markup: {

            inline_keyboard:
              keyboard

          }

        }

      );

    } catch (err) {

      console.error(
        "Admin payment account selection error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not load payment accounts."
      );

    }

  }
);


// ============================================================
// ADMIN — SELECT PAYMENT ACCOUNT
// ============================================================

bot.callbackQuery(
  /^admin_pending_account_(\d+)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const paymentAccountId =
      Number(ctx.match[1]);

    try {

      const account =
        await db.getPaymentAccountById(
          paymentAccountId
        );

      if (!account) {

        return respond("reply", ctx, 
          "❌ Payment account not found."
        );

      }

      /*
       * Store the selected account for this admin.
       *
       * This remains selected while the admin
       * approves multiple withdrawal requests.
       */

      pendingAdminWithdrawal[
        admin.telegram_id
      ] = {

        paymentMethodId: account.payment_method_id,
        paymentAccountId: account.id,
        paymentAccount: account,
        claimMessageId: null,
        claimedWithdrawals: [],
        claimExpiresAt: null
      };

      await showPendingWithdrawals(
        ctx,
        true
      );

    } catch (err) {

      console.error(
        "Admin payment account selection error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not select the payment account."
      );

    }

  }
);


// ============================================================
// SHOW MAXIMUM 5 PENDING WITHDRAWALS
// ============================================================

async function showPendingWithdrawals(
  ctx,
  editMessage = false,
  claimNew = true
) {
  const admin = await getCurrentAdmin(ctx);

  if (!admin) {
    return;
  }

  const adminState =
    pendingAdminWithdrawal[admin.telegram_id];

  if (!adminState) {
    return showAdminPaymentMethods(ctx);
  }

  try {
    /*
     * ----------------------------------------------------------
     * CLAIM NEW WITHDRAWALS
     * ----------------------------------------------------------
     *
     * This is NOT getPendingWithdrawals().
     *
     * It atomically changes:
     *
     * pending -> processing
     *
     * and assigns the rows to this admin.
     */
    let withdrawals;

if (claimNew) {
  const claimResult =
    await db.claimPendingWithdrawals(
      admin.telegram_id,
      adminState.paymentMethodId,
      1
    );

  if (!claimResult || !claimResult.success) {
    return respond("reply", ctx, 
      `❌ ${
        claimResult?.message ||
        "Could not claim withdrawals."
      }`
    );
  }

  withdrawals =
    claimResult.withdrawals || [];

  adminState.claimedWithdrawals =
    withdrawals;

  adminState.claimExpiresAt =
    Date.now() + (5 * 60 * 1000);

} else {
  // Display withdrawals already claimed by this admin.
  withdrawals =
    adminState.claimedWithdrawals || [];
}

    let message =
      "👑 *WITHDRAWALS ASSIGNED TO YOU*\n\n" +
      "━━━━━━━━━━━━━━━━━━━━\n" +
      `💳 Method: *${
        adminState.paymentAccount.pm_amharic_name ||
        adminState.paymentAccount.pm_name ||
        "Unknown"
      }*\n` +
      `📱 Payment Account: \`${displayAccountNumber(adminState.paymentAccount.account_number)}\`\n` +
      `📱 Account Name: \`${adminState.paymentAccount.account_name}\`\n` +
      `💵Account Balance: \`${adminState.paymentAccount.balance} ETB\`\n` +
      `⏱ Claim expires in: *5 minutes*\n` +
      "━━━━━━━━━━━━━━━━━━━━\n\n";

    if (!withdrawals.length) {
      message +=
        "There are no withdrawals available right now.";

      const keyboard = {
        inline_keyboard: [
          [
            {
              text: "🔄 Refresh",
              callback_data:
                "admin_refresh_withdrawals"
            }
          ],
          [
            {
              text: "🏠 Home",
              callback_data:
                "admin_home"
            }
          ]
        ]
      };

      if (editMessage) {
        try {
          await respond("edit", ctx, 
            message,
            {
              parse_mode: "Markdown",
              reply_markup: keyboard
            }
          );
        } catch (err) {
          await respond("reply", ctx, 
            message,
            {
              parse_mode: "Markdown",
              reply_markup: keyboard
            }
          );
        }
      } else {
        await respond("reply", ctx, 
          message,
          {
            parse_mode: "Markdown",
            reply_markup: keyboard
          }
        );
      }

      return;
    }

    /*
     * ----------------------------------------------------------
     * DISPLAY CLAIMED WITHDRAWALS
     * ----------------------------------------------------------
     */
    withdrawals.forEach(
      (withdrawal, index) => {

        message +=
          `*${index + 1}. Withdrawal #${withdrawal.id}*\n` +
          (withdrawal.needs_review ? `⚠️ *REVIEW: ${mdEsc((withdrawal.risk_flags || []).join(", ") || "flagged")}*\n` : "") +
          `👤 User: *${mdEsc(withdrawal.name || "Unknown")}*\n` +
          `💰 Amount: *${withdrawal.amount} ETB*\n` +
          `📱 Account: \`${displayAccountNumber(withdrawal.account_number)}\`\n` +
          `👤 Account name: *${mdEsc(withdrawal.account_name || "—")}*\n` + "\n";

      }
    );

    /*
     * Buttons.
     */
    const keyboard = [];

    withdrawals.forEach(
      (withdrawal) => {

        keyboard.push([
          {
            text:
              `✅ #${withdrawal.id}`,
            callback_data:
              `approve_withdrawal_${withdrawal.id}`
          },
          {
            text:
              `❌ #${withdrawal.id}`,
            callback_data:
              `reject_withdrawal_${withdrawal.id}`
          }
        ]);

      }
    );

    keyboard.push([
      {
        text: "🔄 Refresh",
        callback_data:
          "admin_refresh_withdrawals"
      }
    ]);

    keyboard.push([
      {
        text: "🏠 Home",
        callback_data:
          "admin_home"
      }
    ]);

    const options = {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: keyboard
      }
    };

    /*
     * ----------------------------------------------------------
     * SEND / EDIT TELEGRAM MESSAGE
     * ----------------------------------------------------------
     */
    let sentMessage;

    if (editMessage) {

      try {

        await respond("edit", ctx, 
          message,
          options
        );

        /*
         * The callback message remains the same Telegram message.
         */
        adminState.claimMessageId =
          ctx.callbackQuery?.message?.message_id;

      } catch (err) {

        sentMessage =
          await respond("reply", ctx, 
            message,
            options
          );

        adminState.claimMessageId =
          sentMessage.message_id;

      }

    } else {

      sentMessage =
        await respond("reply", ctx, 
          message,
          options
        );

      adminState.claimMessageId =
        sentMessage.message_id;
    }

    /*
     * Schedule local cleanup if this server instance remains alive.
     *
     * DATABASE lease is still authoritative.
     */
    scheduleWithdrawalClaimCleanup(
      admin.telegram_id
    );

  } catch (err) {

    console.error(
      "showPendingWithdrawals error:",
      err
    );

    await respond("reply", ctx, 
      "❌ Could not load withdrawals."
    );
  }
}

// ============================================================
// ADMIN — REFRESH PENDING LIST
// ============================================================

bot.callbackQuery("admin_refresh_withdrawals", async (ctx) => {
  try {
    await ctx.answerCallbackQuery();

    const adminTelegramId = ctx.from.id;

    // Get the admin's current withdrawal state
    const adminState =
      pendingAdminWithdrawal[adminTelegramId];

    if (!adminState?.paymentMethodId) {
      await respond("reply", ctx, 
        "❌ Please select a payment method first."
      );
      return;
    }

    // Claim a NEW batch of available withdrawals.
    // This should only claim pending/expired withdrawals.
    const claimResult =
      await db.claimPendingWithdrawals(
        adminTelegramId,
        adminState.paymentMethodId,
        1
      );

    if (!claimResult?.success) {
      await respond("reply", ctx, 
        `❌ ${
          claimResult?.message ||
          "Failed to refresh withdrawals."
        }`
      );
      return;
    }

    const withdrawals =
      claimResult.withdrawals || [];

    // Replace the admin's current displayed claim list
    adminState.claimedWithdrawals = withdrawals;

    // New 5-minute claim lease
    if (withdrawals.length > 0) {
      adminState.claimExpiresAt =
        Date.now() + 5 * 60 * 1000;
    } else {
      adminState.claimExpiresAt = null;
    }

    // Update the existing Telegram message
    if (withdrawals.length === 0) {
      await respond("edit", ctx, 
        "📭 *No pending withdrawals available right now.*\n\n" +
        "Tap 🔄 Refresh to check again.",
        {
          parse_mode: "Markdown",
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: "🔄 Refresh",
                  callback_data:
                    "admin_refresh_withdrawals",
                },
              ],
            ],
          },
        }
      );

      return;
    }

    let message =
      "💸 *Pending Withdrawals*\n\n";

    withdrawals.forEach((withdrawal, index) => {
      message +=
        `*${index + 1}. Withdrawal #${withdrawal.id}*\n` +
        `👤 User: *${mdEsc(withdrawal.name || "Unknown")}*\n` +
        `💰 Amount: *${withdrawal.amount} ETB*\n` +
        `📱 Account: \`${displayAccountNumber(withdrawal.account_number)}\`\n` +
        `👤 Account name: *${mdEsc(withdrawal.account_name || "—")}*\n` + "\n";
    });

    const buttons = [];

    withdrawals.forEach((withdrawal) => {
      buttons.push([
        {
          text: `✅ Approve #${withdrawal.id}`,
          callback_data:
            `approve_withdrawal_${withdrawal.id}`,
        },
        {
          text: `❌ Reject #${withdrawal.id}`,
          callback_data:
            `reject_withdrawal_${withdrawal.id}`,
        },
      ]);
    });

    buttons.push([
      {
        text: "🔄 Refresh",
        callback_data:
          "admin_refresh_withdrawals",
      },
    ]);

    await respond("edit", ctx, 
      message,
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: buttons,
        },
      }
    );

    // Save message ID for expiry cleanup
    adminState.claimMessageId =
      ctx.callbackQuery.message.message_id;

  } catch (error) {
    console.error(
      "admin_refresh_withdrawals error:",
      error
    );

    try {
      await ctx.answerCallbackQuery({
        text: "❌ Failed to refresh withdrawals.",
        show_alert: true,
      });
    } catch (_) {}
  }
});

// ============================================================
// ADMIN PENDING BUTTON
// ============================================================

bot.callbackQuery(
  "admin_withdrawals",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(
        ctx
      );


    if (!admin) {

      return;

    }


    await answerCallback(
      ctx
    );


    try {

      const withdrawals =
        await db.getPendingWithdrawals(
          20
        );


      let message =
        "👑 *PENDING WITHDRAWALS*\n\n";


      if (
        !withdrawals ||
        withdrawals.length === 0
      ) {

        message +=
          "There are no pending withdrawals.";

      } else {

        withdrawals.forEach(
          (w, index) => {

            const created =
              w.created_at
                ? new Date(
                    w.created_at
                  ).toLocaleString(
                    "en-GB"
                  )
                : "";


            message +=

              `${index + 1}. 🆔 *#${w.id}*\n` +

              `👤 ${w.name || "Unknown"}\n` +

              `💳 ${w.payment_method_amharic || w.payment_method || "Unknown"}\n` +

              `📱 \`${displayAccountNumber(w.account_number)}\`\n` +

              `👤 Account name: ${w.account_name || "—"}\n` +

              `💰 *${w.amount} ETB*\n` +

              `${created ? `📅 ${created}\n` : ""}` +

              "\n";

          }
        );

      }


      const keyboard = [];


      for (
        const w of withdrawals
      ) {

        keyboard.push([

          {

            text:
              `✅ Approve #${w.id}`,

            callback_data:
              `approve_withdrawal_${w.id}`

          },

          {

            text:
              `❌ Reject #${w.id}`,

            callback_data:
              `reject_withdrawal_${w.id}`

          }

        ]);

      }


      keyboard.push([

        {

          text:
            "🔄 Refresh",

          callback_data:
            "admin_withdrawals"

        },

        {

          text:
            "🏠 Home",

          callback_data:
            "admin_home"

        }

      ]);


      await respond("edit", ctx, 

        message,

        {

          parse_mode:
            "Markdown",

          reply_markup: {

            inline_keyboard:
              keyboard

          }

        }

      );

    } catch (err) {

      console.error(
        "Admin withdrawal list error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not load pending withdrawals."
      );

    }

  }
);
// ============================================================
// ADMIN HOME BUTTON
// ============================================================
bot.callbackQuery("admin_home", async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);
  const admin = await getCurrentAdmin(ctx);
    if (!admin) 
    {
          return denyAccess(ctx);
    }
    try 
    {
      const user = await db.getUserByTelegramId(admin.telegram_id);
      if (!user) 
      {
        return respond("reply", ctx, "❌ Admin account was not found.");
      }
      await removeMenuMessage(ctx);
      await showHome(ctx, user);
    } catch (err) 
    {
      console.error("Admin home error:", err);
    }
  }
);


// ============================================================
// ADMIN APPROVE WITHDRAWAL
// ============================================================

bot.callbackQuery(
  /^approve_withdrawal_(\d+)$/,
  async (ctx) => {
await cleanupExpiredAdminWithdrawalUI(
  ctx.from.id
);
     const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(
      ctx,
      "Approving..."
    );

    await cleanupExpiredAdminWithdrawalUI(
      admin.telegram_id
    );

    const withdrawalId =
      Number(ctx.match[1]);

    try {

      const adminState =
        pendingAdminWithdrawal[
          admin.telegram_id
        ];

      if (!adminState) {
        return respond("reply", ctx, 
          "⏱ Your withdrawal claim has expired. Please press Pending again."
        );
      }

      const result =
        await db.approveWithdrawal(
          withdrawalId,
          admin.telegram_id,
          adminState.paymentAccountId
        );

      if (
        !result ||
        !result.success
      ) {

        /*
         * If the lease expired, remove the stale
         * Telegram UI.
         */
        if (
          result?.message?.toLowerCase()
            .includes("expired")
        ) {

          await cleanupExpiredAdminWithdrawalUI(
            admin.telegram_id
          );

        }

        return respond("reply", ctx, 
          `❌ ${
            result?.message ||
            "Withdrawal approval failed."
          }`
        );
      }

      /*
       * Remove this withdrawal from the local
       * claimed list.
       */
     adminState.claimedWithdrawals =
  (adminState.claimedWithdrawals || []).filter(
    w => Number(w.id) !== Number(withdrawalId)
  );

      /*
       * Send approval notification to user.
       *
       * Keep your existing notification code here.
       */

      /*
       * Refresh the admin's remaining claims.
       */


 pendingAdminWithdrawal[admin.telegram_id];
await respond("reply", ctx, 

  "✅ *WITHDRAWAL APPROVED*\n\n" +

  `🆔 #${withdrawalId}\n` +

  `👤 User: *${result.user_name}*\n` +

  `💰 Amount: *${result.amount} ETB*\n` +

  `📱 Recipient: \`${displayAccountNumber(result.withdrawal.account_number)}\`\n` +

  `👤 Account name: *${mdEsc(result.withdrawal.account_name || "—")}*\n\n` +

  `💳 Paid from: \`${displayAccountNumber(result.payment_account_number)}\`\n` +

  `💰 Account balance after: *${result.payment_account_balance_after} ETB*\n` +

  `👑 Approved by: *${admin.name || admin.telegram_id}*`,

  {
    parse_mode:
      "Markdown"
  }

);
      


      // ------------------------------------------------------
      // Notify user
      // ------------------------------------------------------

      try {

        await respond("send", 

          result.telegram_id,

          tr(await getLang(result.telegram_id), "wd_approved_user", result.amount, displayAccountNumber(result.withdrawal.account_number), result.mainBalance),

          {

            parse_mode:
              "Markdown"

          }

        );

      } catch (notifyError) {

        console.error(
          "Approval notification error:",
          notifyError
        );

      }


      // ------------------------------------------------------
      // Refresh pending list
      // ------------------------------------------------------

      await showPendingWithdrawals(
        ctx,
        true,
        false
      );

    } catch (err) {

      console.error(
        "Approve withdrawal error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Withdrawal approval failed."
      );

    }
  }
);


// ============================================================
// ADMIN REJECT — ASK REASON
// ============================================================

bot.callbackQuery(
  /^reject_withdrawal_(\d+)$/,
  async (ctx) => {

    const admin =
      await getCurrentAdmin(
        ctx
      );


    if (!admin) {

      return;

    }


    await answerCallback(
      ctx
    );


    const telegramId =
      admin.telegram_id;


    const withdrawalId =
      Number(
        ctx.match[1]
      );


    try {

      /*
       * Make sure the withdrawal actually exists
       * and is still pending before asking for a reason.
       */

      const withdrawals =
        await db.getPendingWithdrawals(
          100
        );


      const withdrawal =
        withdrawals.find(
          w =>
            Number(w.id) ===
            withdrawalId
        );


      if (!withdrawal) {

        return respond("reply", ctx, 
          "❌ This withdrawal is no longer pending."
        );

      }


      /*
       * Store rejection state under the
       * CURRENT ADMIN'S Telegram ID.
       *
       * This allows multiple admins to use the
       * bot independently.
       */

      pendingAdminReject[
        telegramId
      ] = {

        withdrawalId,

        withdrawal

      };


      await respond("reply", ctx, 

        "❌ *REJECT WITHDRAWAL*\n\n" +

        `🆔 Withdrawal: *#${withdrawalId}*\n` +

        `👤 User: *${mdEsc(withdrawal.name || "Unknown")}*\n` +

        `💰 Amount: *${withdrawal.amount} ETB*\n` +

        `📱 Account: \`${displayAccountNumber(withdrawal.account_number)}\`\n` +

        `👤 Account name: *${mdEsc(withdrawal.account_name || "—")}*\n\n` +

        "📝 Please type the reason for rejection.\n\n" +

        "Example:\n" +

        "`The account number you sent is not correct.`\n\n" +

        "❌ Send /cancel to cancel.",

        {

          parse_mode:
            "Markdown"

        }

      );

    } catch (err) {

      console.error(
        "Reject preparation error:",
        err
      );

      await respond("reply", ctx, 
        "❌ Could not prepare the withdrawal rejection."
      );

    }

  }
);

// ============================================================
// SUPPORT
// ============================================================

async function showSupport(
  ctx
) {

  const user =
    await db.getUserByTelegramId(
      ctx.from.id
    );


  if (!user) {

    return respond("reply", ctx, 
      await T(ctx, "start_first")
    );

  }


  await respond("reply", ctx, 

    await T(ctx, "support_text")

  );

}


bot.command(
  "support",
  showSupport
);




bot.callbackQuery(
  "user_support",
  async (ctx) => {
  await answerCallback(ctx);
  clearPendingState(ctx.from.id);

    await showSupport(
      ctx
    );

  }
);






// ============================================================
// PLAY
// ============================================================

async function showPlay(
  ctx
) {

  const user =
    await db.getUserByTelegramId(
      ctx.from.id
    );


  if (!user) {

    return respond("reply", ctx, 
      await T(ctx, "start_first")
    );

  }


  await respond("reply", ctx, 

    await T(ctx, "play_ready", user.name, (await db.getUserWalletBalances(ctx.from.id))?.total_balance ?? "0.00"),

    {

      parse_mode:
        "Markdown",

      reply_markup: {

        inline_keyboard: [

          [

            {

              text:
                await T(ctx, "play_open", BOT_TITLE),

              web_app: {

                url:
                  gameUrl(ctx.from.id, await getLang(ctx.from.id))

              }

            }

          ]

        ]

      }

    }

  );

}


bot.command(
  "play",
  showPlay
);

// ============================================================
// ADMIN BROADCAST
// ============================================================

bot.callbackQuery(
  "admin_broadcast",
  async (ctx) => {

    const admin =
      await getCurrentAdminPermission(
        ctx,
        "broadcast"
      );

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const adminTelegramId =
      admin.telegram_id;

    await db.createBroadcastDraft(
      adminTelegramId
    );

    await respond("reply", ctx, 
      "📢 *Create Broadcast*\n\n" +
      "Choose what you want to include.\n\n" +
      "You can choose:\n" +
      "• Image\n" +
      "• Text\n" +
      "• Play button\n\n" +
      "Select at least Image or Text.",
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "🖼 Image",
                callback_data:
                  "broadcast_toggle_image"
              },
              {
                text: "📝 Text",
                callback_data:
                  "broadcast_toggle_text"
              }
            ],
            [
              {
                text: "🎮 Play Button",
                callback_data:
                  "broadcast_toggle_button"
              }
            ],
            [
              {
                text: "➡️ Continue",
                callback_data:
                  "broadcast_continue"
              }
            ],
            [
              {
                text: "❌ Cancel",
                callback_data:
                  "broadcast_cancel"
              }
            ]
          ]
        }
      }
    );
  }
);

// ============================================================
// BROADCAST TOGGLE IMAGE
// ============================================================

bot.callbackQuery(
  "broadcast_toggle_image",
  async (ctx) => {

    const admin =
      await getCurrentAdminPermission(
        ctx,
        "broadcast"
      );

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const draft =
      await db.getBroadcastDraft(
        admin.telegram_id
      );

    if (!draft) {
      return;
    }

    const newValue =
      draft.include_image !== true;

    await db.updateBroadcastOptions(
      admin.telegram_id,
      newValue,
      draft.include_text === true,
      draft.include_button === true
    );

    const updated =
      await db.getBroadcastDraft(
        admin.telegram_id
      );

    await respond("edit", ctx, 
      getBroadcastSelectionText(
        updated
      ),
      {
        parse_mode: "Markdown",
        reply_markup:
          getBroadcastSelectionKeyboard(
            updated
          )
      }
    );
  }
);


// ============================================================
// BROADCAST TOGGLE TEXT
// ============================================================

bot.callbackQuery(
  "broadcast_toggle_text",
  async (ctx) => {

    const admin =
      await getCurrentAdminPermission(
        ctx,
        "broadcast"
      );

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const draft =
      await db.getBroadcastDraft(
        admin.telegram_id
      );

    if (!draft) {
      return;
    }

    const newValue =
      draft.include_text !== true;

    await db.updateBroadcastOptions(
      admin.telegram_id,
      draft.include_image === true,
      newValue,
      draft.include_button === true
    );

    const updated =
      await db.getBroadcastDraft(
        admin.telegram_id
      );

    await respond("edit", ctx, 
      getBroadcastSelectionText(
        updated
      ),
      {
        parse_mode: "Markdown",
        reply_markup:
          getBroadcastSelectionKeyboard(
            updated
          )
      }
    );
  }
);


// ============================================================
// BROADCAST TOGGLE BUTTON
// ============================================================

bot.callbackQuery(
  "broadcast_toggle_button",
  async (ctx) => {

    const admin =
      await getCurrentAdminPermission(
        ctx,
        "broadcast"
      );

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const draft =
      await db.getBroadcastDraft(
        admin.telegram_id
      );

    if (!draft) {
      return;
    }

    const newValue =
      draft.include_button !== true;

    await db.updateBroadcastOptions(
      admin.telegram_id,
      draft.include_image === true,
      draft.include_text === true,
      newValue
    );

    const updated =
      await db.getBroadcastDraft(
        admin.telegram_id
      );

    await respond("edit", ctx, 
      getBroadcastSelectionText(
        updated
      ),
      {
        parse_mode: "Markdown",
        reply_markup:
          getBroadcastSelectionKeyboard(
            updated
          )
      }
    );
  }
);


// ============================================================
// BROADCAST CONTINUE
// ============================================================

bot.callbackQuery(
  "broadcast_continue",
  async (ctx) => {

    const admin =
      await getCurrentAdminPermission(
        ctx,
        "broadcast"
      );

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const draft =
      await db.getBroadcastDraft(
        admin.telegram_id
      );

    if (!draft) {
      return;
    }

    // At least image or text is required.
    if (
      draft.include_image !== true &&
      draft.include_text !== true
    ) {
      return respond("reply", ctx, 
        "❌ Please select at least 🖼 Image or 📝 Text."
      );
    }

    await respond("edit", ctx, 
      "✅ Content selected.\n\n" +
      "Let's build your broadcast..."
    );

    await continueBroadcastBuilder(
      ctx,
      admin.telegram_id
    );
  }
);

// ============================================================
// BROADCAST IMAGE
// ============================================================

// ============================================================
// BROADCAST IMAGE
// ============================================================

bot.on(
  "message:photo",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    const adminTelegramId =
      admin.telegram_id;

    const draft =
      await db.getBroadcastDraft(
        adminTelegramId
      );

    if (!draft) {
      return;
    }

    if (
      draft.status !==
      "waiting_image"
    ) {
      return;
    }

    const photo =
      ctx.message.photo[
        ctx.message.photo.length - 1
      ];

    const fileId =
      photo.file_id;

    await db.updateBroadcastImage(
      adminTelegramId,
      fileId
    );

    await respond("reply", ctx, 
      "✅ Image received."
    );

    await continueBroadcastBuilder(
      ctx,
      adminTelegramId
    );
  }
);

// ============================================================
// DEPOSIT / WITHDRAW APPROVAL — AUTOMATIC OR MANUAL
// ============================================================
// ⏳ Pending (main admin) -> 📥 Deposits / 📤 Withdrawals / ⚙️ Approval modes.
// A deposit admin's Pending opens the deposits, a withdrawal admin's Pending opens the withdrawals.
//   deposit  auto   = links.et check + credit right away (as before)
//   deposit  manual = links.et check, then the deposit waits in Pending and deposit admins get Approve / Reject buttons
//   withdraw manual = requests wait in Pending, an admin claims and approves them (as before)
//   withdraw auto   = the bot approves requests that passed every safety check from an account with enough balance,
//                     and tells withdrawal admins to send the money. Flagged requests still wait for a main admin.
// Only a main admin can change the modes (db.setApprovalMode checks it again).

const APPROVAL_TEXTS = {
  dep_manual_received_user: {
    en: (ref) => `⏳ *Your deposit was received.*\n\n🧾 Reference: \`${ref}\`\n\nAn admin will check the payment and approve it shortly. You will get a message when it is added to your balance.`,
    am: (ref) => `⏳ *የገቢ ጥያቄዎ ደርሷል።*\n\n🧾 የግብይት ቁጥር፦ \`${ref}\`\n\nአስተዳዳሪ ክፍያውን አረጋግጦ በቅርቡ ያጸድቀዋል። ወደ ሂሳብዎ ሲጨመር መልእክት ይደርስዎታል።`
  },
  dep_manual_ask_amount: {
    en: (ref) => `🧾 Reference: \`${ref}\`\n\n💰 *How much did you send?*\nType the amount in ETB, for example \`100\`.`,
    am: (ref) => `🧾 የግብይት ቁጥር፦ \`${ref}\`\n\n💰 *ስንት ብር ላኩ?*\nመጠኑን በብር ይጻፉ፤ ለምሳሌ \`100\`።`
  },
  dep_manual_bad_amount: {
    en: () => `❌ Please type the amount as a number, for example \`100\`.`,
    am: () => `❌ እባክዎ መጠኑን በቁጥር ይጻፉ፤ ለምሳሌ \`100\`።`
  },
  dep_approved_user: {
    en: (amount, bal) => `✅ *Your deposit was approved!*\n\n💰 ${amount} ETB was added to your balance.\n💰 Play balance: *${bal} ETB*`,
    am: (amount, bal) => `✅ *የገቢ ጥያቄዎ ጸድቋል!*\n\n💰 ${amount} ብር ወደ ሂሳብዎ ተጨምሯል።\n💰 የመጫወቻ ሂሳብ፦ *${bal} ETB*`
  },
  dep_rejected_user: {
    en: (ref, reason) => `❌ *Your deposit was not approved.*\n\n🧾 Reference: \`${ref}\`\n📝 Reason: ${reason}\n\nIf you think this is a mistake, please contact support.`,
    am: (ref, reason) => `❌ *የገቢ ጥያቄዎ አልጸደቀም።*\n\n🧾 የግብይት ቁጥር፦ \`${ref}\`\n📝 ምክንያት፦ ${reason}\n\nስህተት ነው ብለው ካሰቡ እባክዎ ድጋፍን ያነጋግሩ።`
  },
  wd_auto_approved_user: {
    en: (amount, account, bal) => `✅ *Your withdrawal request was approved!*\n\n💰 Amount: *${amount} ETB*\n📱 Account: \`${account}\`\n\n⏳ The money will be sent to your account shortly.\n💰 New balance: *${bal} ETB*`,
    am: (amount, account, bal) => `✅ *የወጪ ጥያቄዎ ጸድቋል!*\n\n💰 መጠን፦ *${amount} ETB*\n📱 አካውንት፦ \`${account}\`\n\n⏳ ገንዘቡ በቅርቡ ወደ አካውንትዎ ይላካል።\n💰 አዲሱ ቀሪ ሂሳብ፦ *${bal} ETB*`
  }
};
for (const [k, v] of Object.entries(APPROVAL_TEXTS)) I18N[k] = { ...(I18N[k] || {}), ...v };   // other languages come from the language files

// reasons a deposit admin can pick when rejecting (shown to the player in their language); ✍️ lets the admin type one
const DEPOSIT_REJECT_REASONS = [
  { en: "The money did not arrive in our account.", am: "ገንዘቡ ወደ አካውንታችን አልደረሰም።",
    om: "Maallaqni herrega keenya hin geenye.", ti: "እቲ ገንዘብ ናብ ሕሳብና ኣይበጽሐን።",
    so: "Lacagtu ma soo gaarin akoonkayaga.", aa: "Lacag ni akoonti mafinna." },
  { en: "The amount or reference does not match.", am: "መጠኑ ወይም የግብይት ቁጥሩ አይዛመድም።",
    om: "Hammi ykn lakkoofsi daldalaa wal hin simu.", ti: "እቲ መጠን ወይ ቁጽሪ ልውውጥ ኣይሰማማዕን።",
    so: "Lacagta ama lambarka macaamilka isma waafaqsana.", aa: "Lacag manga hinnay transaction lakkoofsa ma ittaalle." },
  { en: "This reference was already used.", am: "ይህ የግብይት ቁጥር ከዚህ በፊት ጥቅም ላይ ውሏል።",
    om: "Lakkoofsi daldalaa kun duraan itti fayyadameera.", ti: "እዚ ቁጽሪ ልውውጥ ቅድሚ ሕጂ ተጠቒምሉ እዩ።",
    so: "Lambarkan macaamilka hore ayaa loo isticmaalay.", aa: "A transaction lakkoofsa duma xiqsiisime." },
  { en: "Suspicious or invalid reference.", am: "አጠራጣሪ ወይም ትክክል ያልሆነ የግብይት ቁጥር።",
    om: "Lakkoofsa daldalaa shakkisiisaa ykn sirrii hin taane.", ti: "ዘጠራጥር ወይ ቅኑዕ ዘይኮነ ቁጽሪ ልውውጥ።",
    so: "Lambar macaamil laga shakiyo ama aan sax ahayn.", aa: "Shakki le hinnay meqe hinna transaction lakkoofsa." }
];

const APPROVAL_MODE_LABEL = { auto: "🤖 Automatic", manual: "👤 Manual" };

// admin telegramId -> manual deposit request id: the admin is typing the amount / a reject reason for it
const pendingDepositAmount = new Map();
const pendingDepositReason = new Map();
// player telegramId -> { ref, message }: manual mode, the reference is in and we are waiting for the amount they sent
const pendingManualDepositRef = new Map();

// amount from a pasted telebirr / M-Pesa SMS: "ETB 100.00", "100.00 ETB", "100 Birr", "100 ብር" (first match = the
// transferred amount; the balance comes later in those SMS). null when the player only sent the reference.
function parseSmsAmount(text) {
  const t = String(text || "").trim();
  if (!/\s/.test(t)) return null;   // a bare reference such as "CK12ETB34" is never an amount
  const m = t.match(/(?:\bETB|\bBirr|ብር)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\b/i) ||
            t.match(/\b([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:ETB\b|Birr\b|ብር)/i);
  if (!m) return null;
  const v = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(v) && v > 0 && v <= 1000000 ? v : null;
}

function parseTypedAmount(text) {
  const v = Number(String(text || "").replace(/,/g, "").replace(/\s*(etb|birr|ብር)\s*$/i, "").trim());
  return Number.isFinite(v) && v > 0 && v <= 1000000 ? Math.round(v * 100) / 100 : null;
}

async function getApprovalModesSafe() {
  try { return await db.getApprovalModes(); }
  catch (err) {
    console.error("getApprovalModes error (using defaults):", err);
    return { deposit: "auto", withdraw: "manual" };
  }
}

// deposit approval mode = manual: no links.et check. The reference, payment method and the account the player was
// shown are saved for a deposit admin, who checks the account by hand.
async function handleManualDepositText(ctx, telegramId, text, lang) {
  const key = String(telegramId);
  const paymentMethod = ctx.session.paymentMethod || {};
  const shown = ctx.session.depositAccount || {};

  // step 2: the reference is in, this message is the amount the player sent
  const waiting = pendingManualDepositRef.get(key);
  if (waiting) {
    const amount = parseTypedAmount(text);
    if (!amount) return respond("reply", ctx, tr(lang, "dep_manual_bad_amount"), { parse_mode: "Markdown" });
    pendingManualDepositRef.delete(key);
    return saveManualDepositRequest(ctx, telegramId, lang, paymentMethod, shown, waiting.ref, waiting.message, amount);
  }

  // step 1: the reference (or the whole SMS)
  const n = String(paymentMethod.name || "").toLowerCase();
  const typeName = n === "telebirr" ? "telebirr" : (n === "m-pesa" || n === "mpesa") ? "m-pesa" : null;
  let ref = null;
  try { if (typeName) ref = await extractInvoiceNumber(typeName, text); } catch (_) {}
  if (!ref && /^[A-Za-z0-9-]{4,60}$/.test(text.trim())) ref = text.trim();
  if (!ref) return respond("reply", ctx, tr(lang, "dep_txn_not_found"));
  ref = String(ref).toUpperCase();

  const smsAmount = parseSmsAmount(text);
  if (smsAmount) return saveManualDepositRequest(ctx, telegramId, lang, paymentMethod, shown, ref, text, smsAmount);

  // only the reference was sent: ask how much (pendingDeposit stays set, so the next message comes back here)
  pendingManualDepositRef.set(key, { ref, message: text });
  return respond("reply", ctx, tr(lang, "dep_manual_ask_amount", ref), { parse_mode: "Markdown" });
}

async function saveManualDepositRequest(ctx, telegramId, lang, paymentMethod, shown, ref, message, amount) {
  const r = await db.createManualDepositRequest({
    telegramId,
    paymentMethodId: paymentMethod.id,
    paymentAccountId: shown.id,
    reference: ref,
    message,
    shownAccountName: shown.name,
    shownAccountNumber: shown.number,
    requestedAmount: amount
  });
  clearPendingState(telegramId);
  // the request shows under ⏳ Pending -> 📥 Deposits; with 📥 deposit alerts ON the deposit + main admins also get a message
  db.getUserByTelegramId(telegramId)
    .then((u) => alertManualDepositRequest(telegramId, u, r.request, paymentMethod, shown))
    .catch((e) => console.error("manual deposit alert error:", e.message));
  await respond("reply", ctx, tr(lang, "dep_manual_received_user", r.request.reference), { parse_mode: "Markdown" });
}

function manualDepositText(r) {
  const pm = r.pm_amharic_name || r.pm_name || "—";
  let t =
    `📥 *Deposit request #${r.id}*\n` +
    `👤 Player: *${mdEsc(r.user_name || "Unknown")}*` + (r.user_phone ? ` (\`${displayAccountNumber(r.user_phone)}\`)` : "") + `\n` +
    `🧾 Reference: \`${r.reference}\`\n` +
    (r.requested_amount != null ? `💰 Player says they sent: *${Number(r.requested_amount).toFixed(2)} ETB*\n` : "") +
    `💳 Method: ${r.pm_emoji || ""} *${mdEsc(pm)}*\n` +
    `📱 Account shown to player: \`${displayAccountNumber(r.shown_account_number) || "—"}\` ${mdEsc(r.shown_account_name || "")}\n` +
    `📅 ${bnWhen(r.created_at)}\n`;
  const msg = String(r.message || "").trim();
  if (msg && msg.toUpperCase() !== String(r.reference).toUpperCase()) {
    t += `💬 Player sent: ${mdEsc(msg.length > 300 ? msg.slice(0, 300) + "…" : msg)}\n`;
  }
  if (r.used_deposit_id) t += `⚠️ *This reference already exists in deposit #${r.used_deposit_id}* (${r.used_deposit_status}).\n`;
  return t;
}

function manualDepositButtons(id) {
  return [
    { text: `✅ Approve #${id}`, callback_data: `admin_mdok_${id}` },
    { text: `❌ Reject #${id}`, callback_data: `admin_mdno_${id}` }
  ];
}

function rejectReasonKeyboard(id) {
  const kb = DEPOSIT_REJECT_REASONS.map((r, i) => [{ text: `❌ ${r.en}`, callback_data: `admin_mdnr_${id}_${i}` }]);
  kb.push([{ text: "✍️ Type a reason", callback_data: `admin_mdnt_${id}` }]);
  kb.push([{ text: "⬅️ Pending deposits", callback_data: "admin_pdep" }]);
  return kb;
}

// ============================================================
// ADMIN ALERTS (deposit / withdrawal / new user), each switched ON/OFF by the main admin:
//   📥 deposit alerts    (Money Controls) -> main + deposit admins:    automatic deposit credited, manual deposit requested
//   📤 withdrawal alerts (Money Controls) -> main + withdrawal admins: manual withdrawal requested, automatic withdrawal
//      approved ("SEND THIS WITHDRAWAL NOW"), automatic approval failed (waiting in Pending). OFF = none of these.
//   👤 new user alerts   (Statistics)     -> main + statistics admins: a new player registered
// Test accounts (Telegram ids 1–300) never trigger an alert. Alerts are sent in the background, the player never waits.
// Two bots run this file (BOT_TOKEN, BOT_TOKEN2): an alert goes out through the bot that saw the event; if the admin never
// opened that bot, it is sent through the other one.
// ============================================================
const ADMIN_ALERT_LABEL = { deposit: "📥 Deposit alerts", withdrawal: "📤 Withdrawal alerts", new_user: "👤 New user alerts" };
const ADMIN_ALERT_BY_CODE = { dep: "deposit", wd: "withdrawal", new: "new_user" };

function isTestTelegramId(telegramId) {
  const n = Number(telegramId);
  return Number.isFinite(n) && n >= 1 && n <= 300;
}

async function getAdminAlertSettingsSafe() {
  try { return await db.getAdminAlertSettings(); }
  catch (err) { console.error("getAdminAlertSettings error:", err.message); return { deposit: false, withdrawal: false, new_user: false }; }
}

let otherBotApi;   // undefined = not looked up yet, null = there is no other bot
function getOtherBotApi() {
  if (otherBotApi === undefined) {
    const tokens = [process.env.BOT_TOKEN, process.env.BOT_TOKEN2, process.env.bot_token2].map((t) => String(t || "").trim());
    const other = tokens.find((t) => t && t !== BOT_TOKEN);
    otherBotApi = other ? new Api(other) : null;
  }
  return otherBotApi;
}

// a failure that is the connection to Telegram (not an answer from Telegram): worth trying again
function isNetworkError(e) {
  return !!e && (e.name === "HttpError" || /Network request for .* failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed/i.test(tgErrorText(e) + " " + String(e.error?.message || "")));
}

// send an alert to one admin. A network error is retried (after 2 s and 5 s); when this bot still cannot reach the admin
// (network, never started it, blocked it ...) the other bot is tried once.
async function sendAdminAlert(chatId, text, extra = {}) {
  try {
    for (let attempt = 1; ; attempt++) {
      try { return await respond("send", chatId, text, extra); }
      catch (e) {
        if (attempt >= 3 || !isNetworkError(e)) throw e;
        console.warn(`[alerts] network error sending to admin ${chatId} (attempt ${attempt}/3), retrying`);
        await new Promise((r) => setTimeout(r, attempt === 1 ? 2000 : 5000));
      }
    }
  } catch (e) {
    const d = tgErrorText(e);
    const other = getOtherBotApi();   // whatever stopped this bot (never opened, blocked, network ...), try the other bot once
    if (!other) throw e;
    console.warn(`[alerts] admin ${chatId} not reachable through this bot (${d}), trying the other bot`);
    try { return await other.sendMessage(chatId, text, extra); }
    catch (e2) {
      if (/can't parse entities/i.test(tgErrorText(e2)) && extra.parse_mode) {
        const x = { ...extra }; delete x.parse_mode;
        return other.sendMessage(chatId, text, x);
      }
      throw e2;
    }
  }
}

// key = deposit | withdrawal | new_user. text may be a function (role) => text, so a role can get a different text.
// Never throws, never waits for Telegram: call it without await.
function sendAdminAlerts(key, telegramId, text, extra = {}) {
  if (isTestTelegramId(telegramId)) return Promise.resolve();
  return (async () => {
    const settings = await getAdminAlertSettingsSafe();
    if (settings[key] !== true) { console.log(`[alerts] ${key} alert for TG ${telegramId} not sent: switch is OFF`); return; }
    const admins = await db.getAdminAlertRecipients(key);
    let ok = 0;
    for (const { telegramId: id, role } of admins) {
      const body = typeof text === "function" ? text(role) : text;
      try { await sendAdminAlert(id, body, { parse_mode: "Markdown", ...extra }); ok++; }
      catch (e) { console.warn(`[alerts] ${key} alert to admin ${id} failed:`, tgErrorText(e)); }
    }
    console.log(`[alerts] ${key} alert for TG ${telegramId}: sent to ${ok}/${admins.length} admin(s)`);
  })().catch((err) => console.error(`${key} alert error:`, err));
}

function alertWhen(d = new Date()) {
  try {
    return new Date(d).toLocaleString("en-GB", { timeZone: "Africa/Addis_Ababa", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });
  } catch (_) { return new Date(d).toISOString().slice(0, 16).replace("T", " "); }
}

function alertPlayerLine(u) {
  return `👤 Player: *${mdEsc(u?.name || "Unknown")}*` + (u?.phone ? ` (\`${displayAccountNumber(u.phone)}\`)` : "") + (u?.id ? `  ID ${u.id}` : "");
}

// a player's deposit was credited automatically (receipt verified)
function alertAutoDeposit(telegramId, user, receipt, result, paymentMethod) {
  const dep = result?.deposit || {};
  const amount = Number(dep.amount ?? receipt?.settledAmount ?? 0);
  const pm = paymentMethod?.name || "";
  sendAdminAlerts("deposit", telegramId,
    "✅ *DEPOSIT RECEIVED (automatic)*\n\n" +
    alertPlayerLine(user) + "\n" +
    `💰 Amount: *${admEtb(amount)} ETB*\n` +
    (pm ? `💳 Method: *${mdEsc(pm)}*\n` : "") +
    `🧾 Reference: \`${dep.reference || receipt?.receiptNo || "—"}\`\n` +
    (dep.id ? `🆔 Deposit #${dep.id}\n` : "") +
    `📅 ${alertWhen()}`
  );
}

// a player asked for a manual deposit (deposit approval mode = manual): it waits in Pending -> Deposits
function alertManualDepositRequest(telegramId, user, request, paymentMethod, shown) {
  const pm = paymentMethod?.name || "";
  sendAdminAlerts("deposit", telegramId,
    "📥 *NEW DEPOSIT REQUEST (manual)*\n\n" +
    (request?.id ? `🆔 Request #${request.id}\n` : "") +
    alertPlayerLine(user) + "\n" +
    (request?.requested_amount != null ? `💰 Player says they sent: *${admEtb(request.requested_amount)} ETB*\n` : "") +
    (pm ? `💳 Method: *${mdEsc(pm)}*\n` : "") +
    `🧾 Reference: \`${request?.reference || "—"}\`\n` +
    (shown?.number ? `📱 Account shown: \`${displayAccountNumber(shown.number)}\`\n` : "") +
    `📅 ${alertWhen()}`,
    { reply_markup: { inline_keyboard: [[{ text: "📥 Open pending deposits", callback_data: "admin_pdep" }]] } }
  );
}

// a player asked for a withdrawal that waits for an admin (withdraw approval mode = manual)
function alertManualWithdrawalRequest(created) {
  const pm = created?.payment_method_name || "";
  sendAdminAlerts("withdrawal", created?.telegram_id,
    "📤 *NEW WITHDRAWAL REQUEST (manual)*\n\n" +
    `🆔 Withdrawal #${created?.withdrawal_id}\n` +
    `👤 Player: *${mdEsc(created?.user_name || "Unknown")}*` + (created?.user_id ? `  ID ${created.user_id}` : "") + "\n" +
    `💰 Amount: *${admEtb(created?.amount)} ETB*\n` +
    (pm ? `💳 Method: ${created?.payment_method_emoji || ""} *${mdEsc(pm)}*\n` : "") +
    `📱 Send to: \`${displayAccountNumber(created?.account_number) || "—"}\`\n` +
    `👤 Account name: *${mdEsc(created?.account_name || "—")}*\n` +
    `📅 ${alertWhen()}`,
    { reply_markup: { inline_keyboard: [[{ text: "⏳ Pending", callback_data: "admin_pending" }]] } }
  );
}

// a new player registered (not a reconnected account). The phone number is shown to main admins only.
function alertNewUser(telegramId, user, telegramUsername) {
  sendAdminAlerts("new_user", telegramId, (role) =>
    "👤 *NEW PLAYER REGISTERED*\n\n" +
    `👤 Name: *${mdEsc(user?.name || "Unknown")}*\n` +
    `🔗 Username: ${telegramUsername ? "@" + mdEsc(telegramUsername) : "none"}\n` +
    (role === "main" && user?.phone ? `📱 Phone: \`${displayAccountNumber(user.phone)}\`\n` : "") +
    `🆔 ID ${user?.id ?? "—"}  ·  TG \`${telegramId}\`\n` +
    `📅 ${alertWhen(user?.created_at || new Date())}`
  );
}

// a withdrawal was approved by the bot (approved = auto) or could not be (left in Pending): tell the withdrawal admins.
// Only when 📤 withdrawal alerts are ON (Money Controls), never for test accounts (TG ids 1–300).
async function notifyWithdrawalApprovers(text, telegramId) {
  try {
    if (isTestTelegramId(telegramId)) return;
    if ((await getAdminAlertSettingsSafe()).withdrawal !== true) return;
    const ids = await db.getWithdrawalApproverTelegramIds();
    const reply_markup = { inline_keyboard: [[{ text: "⏳ Pending", callback_data: "admin_pending" }]] };
    for (const id of ids) {
      try { await sendAdminAlert(id, text, { parse_mode: "Markdown", reply_markup }); }
      catch (e) { console.warn(`withdrawal alert to admin ${id} failed:`, tgErrorText(e)); }
    }
  } catch (err) {
    console.error("notifyWithdrawalApprovers error:", err);
  }
}

// called right after a withdrawal request was created. Returns true when the bot approved it.
async function handleNewWithdrawalApproval(created) {
  const modes = await getApprovalModesSafe();
  if (modes.withdraw !== "auto" || !created?.withdrawal_id) {
    if (created?.withdrawal_id) alertManualWithdrawalRequest(created);   // waits for an admin: 📤 withdrawal alert (if ON)
    return false;
  }

  const r = await db.autoApproveWithdrawal(created.withdrawal_id);
  if (r && r.success) {
    try {
      await respond("send", r.telegram_id,
        tr(await getLang(r.telegram_id), "wd_auto_approved_user", r.amount, displayAccountNumber(r.account_number), r.mainBalance),
        { parse_mode: "Markdown" });
    } catch (e) { console.error("auto withdrawal user message error:", e); }

    await notifyWithdrawalApprovers(
      "💸 *SEND THIS WITHDRAWAL NOW*\n_(approved automatically by the bot)_\n\n" +
      `🆔 #${r.withdrawal_id}\n` +
      `👤 Player: *${mdEsc(r.user_name || "Unknown")}*\n` +
      `💰 Amount: *${r.amount} ETB*\n` +
      `📱 Send to: \`${displayAccountNumber(r.account_number)}\`\n` +
      `👤 Account name: *${mdEsc(r.account_name || "—")}*\n\n` +
      `💳 Pay from: \`${displayAccountNumber(r.payment_account_number)}\` ${mdEsc(r.payment_account_name || "")}\n` +
      `💰 Account balance after: *${r.payment_account_balance_after} ETB*`,
      r.telegram_id
    );
    return true;
  }

  const why = {
    needs_review: "flagged by the safety checks, a main admin must approve it",
    no_account_balance: "no payment account of this method has enough balance",
  }[r?.reason] || (r?.message || "automatic approval failed");
  if (r?.reason !== "not_pending") {
    await notifyWithdrawalApprovers(
      "⏳ *WITHDRAWAL WAITING IN PENDING*\n\n" +
      `🆔 #${created.withdrawal_id}\n` +
      `👤 Player: *${mdEsc(created.user_name || "Unknown")}*\n` +
      `💰 Amount: *${created.amount} ETB*\n\n` +
      `ℹ️ Not approved automatically: ${mdEsc(why)}.`,
      created.telegram_id
    );
  }
  return false;
}

// ⏳ Pending: main admin picks deposits or withdrawals, the other roles go straight to their list
async function showPendingMenu(ctx, admin, edit = false) {
  const [counts, modes] = await Promise.all([db.getPendingCounts(), getApprovalModesSafe()]);
  const text =
    "⏳ *PENDING*\n\n" +
    `📥 Deposits waiting: *${counts.deposits}*\n` +
    `📤 Withdrawals waiting: *${counts.withdrawals}*\n\n` +
    "*Approval modes*\n" +
    `📥 Deposit: *${APPROVAL_MODE_LABEL[modes.deposit]}*\n` +
    `📤 Withdraw: *${APPROVAL_MODE_LABEL[modes.withdraw]}*`;
  const keyboard = [
    [
      { text: `📥 Deposits (${counts.deposits})`, callback_data: "admin_pdep" },
      { text: `📤 Withdrawals (${counts.withdrawals})`, callback_data: "admin_withdrawals" }
    ]
  ];
  if (admin.admin_role === "main") keyboard.push([{ text: "⚙️ Approval modes", callback_data: "admin_apm" }]);
  keyboard.push([{ text: "🔄 Refresh", callback_data: "admin_pending" }, { text: "🏠 Home", callback_data: "admin_home" }]);
  const extra = { parse_mode: "Markdown", reply_markup: { inline_keyboard: keyboard } };
  if (edit) { try { return await respond("edit", ctx, text, extra); } catch (_) {} }
  return respond("reply", ctx, text, extra);
}

bot.callbackQuery("admin_pending", async (ctx) => {
  const admin = await getCurrentAdmin(ctx);
  if (!admin) return;
  if (admin.admin_role === "withdrawal") {
    await answerCallback(ctx);
    delete pendingAdminWithdrawal[admin.telegram_id];
    await cleanupExpiredAdminWithdrawalUI(admin.telegram_id);
    return showAdminPaymentMethods(ctx).catch((err) => console.error("Admin payment method selection error:", err));
  }
  if (admin.admin_role === "deposit") {
    await answerCallback(ctx);
    return showPendingDeposits(ctx, true);
  }
  if (admin.admin_role !== "main") {
    return denyAccess(ctx);
  }
  await answerCallback(ctx);
  try { await showPendingMenu(ctx, admin, true); }
  catch (err) {
    console.error("Pending menu error:", err);
    await respond("reply", ctx, "❌ Could not load the pending lists.");
  }
});

// ---------- ⚙️ Approval modes (main admin only) ----------

async function showApprovalModes(ctx, edit = true) {
  const modes = await getApprovalModesSafe();
  const mark = (f, m) => (modes[f] === m ? "✅ " : "");
  const text =
    "⚙️ *APPROVAL MODES*\n\n" +
    `📥 *Deposit:* ${APPROVAL_MODE_LABEL[modes.deposit]}\n` +
    "🤖 Automatic = the bot checks the receipt and adds the money right away.\n" +
    "👤 Manual = the bot checks the receipt, then a deposit admin approves it in Pending.\n\n" +
    `📤 *Withdraw:* ${APPROVAL_MODE_LABEL[modes.withdraw]}\n` +
    "🤖 Automatic = the bot approves safe requests at once and tells withdrawal admins to send the money. Flagged requests still wait for a main admin.\n" +
    "👤 Manual = requests wait in Pending until an admin approves them.";
  const keyboard = [
    [
      { text: `${mark("deposit", "auto")}📥 Deposit: 🤖 Auto`, callback_data: "admin_apm_deposit_auto" },
      { text: `${mark("deposit", "manual")}📥 Deposit: 👤 Manual`, callback_data: "admin_apm_deposit_manual" }
    ],
    [
      { text: `${mark("withdraw", "auto")}📤 Withdraw: 🤖 Auto`, callback_data: "admin_apm_withdraw_auto" },
      { text: `${mark("withdraw", "manual")}📤 Withdraw: 👤 Manual`, callback_data: "admin_apm_withdraw_manual" }
    ],
    [{ text: "⬅️ Pending", callback_data: "admin_pending" }, { text: "🏠 Home", callback_data: "admin_home" }]
  ];
  const extra = { parse_mode: "Markdown", reply_markup: { inline_keyboard: keyboard } };
  if (edit) { try { return await respond("edit", ctx, text, extra); } catch (_) {} }
  return respond("reply", ctx, text, extra);
}

bot.callbackQuery("admin_apm", async (ctx) => {
  const admin = await getCurrentAdmin(ctx);
  if (!admin || admin.admin_role !== "main") {
    return denyAccess(ctx);
  }
  await answerCallback(ctx);
  await showApprovalModes(ctx, true);
});

bot.callbackQuery(/^admin_apm_(deposit|withdraw)_(auto|manual)$/, async (ctx) => {
  const admin = await getCurrentAdmin(ctx);
  if (!admin || admin.admin_role !== "main") {
    return denyAccess(ctx);
  }
  const [, feature, mode] = ctx.match;
  try {
    const r = await db.setApprovalMode(feature, mode, admin.telegram_id);
    if (!r.success) return ctx.answerCallbackQuery({ text: `❌ ${r.message}`, show_alert: true }).catch(() => {});
    console.log(`[approval] ${admin.name || admin.telegram_id} set ${feature} approval to ${mode}`);
    await answerCallback(ctx, `✅ ${feature === "deposit" ? "Deposit" : "Withdraw"}: ${mode === "auto" ? "Automatic" : "Manual"}`);
    await showApprovalModes(ctx, true);
  } catch (err) {
    console.error("setApprovalMode error:", err);
    await ctx.answerCallbackQuery({ text: "❌ Could not save the approval mode.", show_alert: true }).catch(() => {});
  }
});

// ---------- 📥 Pending deposits (deposit admin / main admin, manual mode) ----------

const DEP_BACK_KB = { inline_keyboard: [[{ text: "📥 Next deposit", callback_data: "admin_pdep" }, { text: "🏠 Home", callback_data: "admin_home" }]] };

async function showPendingDeposits(ctx, edit = true) {
  try {
    // like Pending withdrawals: ONE request, locked to this admin for 5 minutes (db.claimManualDeposit)
    const claim = await db.claimManualDeposit(ctx.from.id);
    if (!claim.success) return respond("reply", ctx, `❌ ${claim.message}`);
    const r = claim.request;
    const counts = await db.getPendingCounts().catch(() => null);
    let text = "📥 *DEPOSIT ASSIGNED TO YOU*\n" + (counts ? `⏳ Waiting in total: *${counts.deposits}*\n` : "") + "⏱ Claim expires in: *5 minutes*\n━━━━━━━━━━━━━━━━━━━━\n\n";
    const keyboard = [];
    if (!r) text = "📥 *PENDING DEPOSITS*\n\nThere are no deposits available right now.";
    else {
      text += manualDepositText(r);
      keyboard.push(manualDepositButtons(r.id));
    }
    keyboard.push([{ text: "🔄 Refresh", callback_data: "admin_pdep" }]);
    keyboard.push([{ text: "⬅️ Pending", callback_data: "admin_pending" }, { text: "🏠 Home", callback_data: "admin_home" }]);
    const extra = { parse_mode: "Markdown", reply_markup: { inline_keyboard: keyboard } };
    if (edit) { try { return await respond("edit", ctx, text, extra); } catch (_) {} }
    return respond("reply", ctx, text, extra);
  } catch (err) {
    console.error("showPendingDeposits error:", err);
    return respond("reply", ctx, "❌ Could not load pending deposits.");
  }
}

// the request is not pending any more: say who handled it
function handledText(r) {
  return `ℹ️ Deposit request #${r.id} is already ${r.status}` + (r.handled_by_name ? ` (by ${mdEsc(r.handled_by_name)})` : "") + ".";
}

// the reference is already in deposits: nothing is saved, the admin can reject the request with a reason
function duplicateWarning(r, existing) {
  const ex = existing || { id: r.used_deposit_id, status: r.used_deposit_status };
  return (
    "⚠️ *REFERENCE ALREADY USED — NOT SAVED*\n\n" +
    `🧾 Reference \`${r.reference}\` already exists in deposit *#${ex.id}*` +
    (ex.status ? ` (${ex.status}` + (ex.amount ? `, ${ex.amount} ETB` : "") + (ex.user_name ? `, ${mdEsc(ex.user_name)}` : "") + ")" : "") + ".\n\n" +
    "Reject this request with a reason:"
  );
}

bot.callbackQuery("admin_pdep", async (ctx) => {
  const admin = await getCurrentAdminPermission(ctx, "deposits");
  if (!admin) return;
  await answerCallback(ctx);
  await showPendingDeposits(ctx, true);
});

// ✅ Approve: the admin types the amount that arrived (or is told the reference was already used)
bot.callbackQuery(/^admin_mdok_(\d+)$/, async (ctx) => {
  const admin = await getCurrentAdminPermission(ctx, "deposits");
  if (!admin) return;
  await answerCallback(ctx);
  const id = Number(ctx.match[1]);
  try {
    const r = await db.getManualDepositRequest(id);
    if (!r) return respond("reply", ctx, "❌ Deposit request not found.");
    if (r.status !== "pending") return respond("reply", ctx, handledText(r), { parse_mode: "Markdown" });
    const chk = await db.checkManualDepositClaim(id, admin.telegram_id);
    if (!chk.ok) return respond("reply", ctx, chk.message, { reply_markup: DEP_BACK_KB });
    if (r.used_deposit_id) {
      return respond("reply", ctx, duplicateWarning(r), { parse_mode: "Markdown", reply_markup: { inline_keyboard: rejectReasonKeyboard(id) } });
    }
    clearPendingState(admin.telegram_id);
    pendingDepositAmount.set(String(admin.telegram_id), id);
    await respond("reply", ctx,
      `✍️ *Approve deposit request #${id}*\n\n` + manualDepositText(r) +
      "\nCheck the account, then type the amount in ETB that arrived (for example `150`).\n⏱ This deposit stays assigned to you for 5 minutes from when you opened it.\nSend /cancel to stop.",
      { parse_mode: "Markdown" });
  } catch (err) {
    console.error("Approve manual deposit error:", err);
    await respond("reply", ctx, "❌ Could not open the deposit request.");
  }
});

// ❌ Reject: pick a reason (or type one)
bot.callbackQuery(/^admin_mdno_(\d+)$/, async (ctx) => {
  const admin = await getCurrentAdminPermission(ctx, "deposits");
  if (!admin) return;
  await answerCallback(ctx);
  const id = Number(ctx.match[1]);
  const r = await db.getManualDepositRequest(id).catch(() => null);
  if (!r) return respond("reply", ctx, "❌ Deposit request not found.");
  if (r.status !== "pending") return respond("reply", ctx, handledText(r), { parse_mode: "Markdown" });
  const chk = await db.checkManualDepositClaim(id, admin.telegram_id);
  if (!chk.ok) return respond("reply", ctx, chk.message, { reply_markup: DEP_BACK_KB });
  await respond("reply", ctx,
    "❌ *REJECT DEPOSIT REQUEST*\n\n" + manualDepositText(r) + "\nWhy is it rejected? The player sees the reason.",
    { parse_mode: "Markdown", reply_markup: { inline_keyboard: rejectReasonKeyboard(id) } });
});

bot.callbackQuery(/^admin_mdnr_(\d+)_(\d)$/, async (ctx) => {
  const admin = await getCurrentAdminPermission(ctx, "deposits");
  if (!admin) return;
  const reason = DEPOSIT_REJECT_REASONS[Number(ctx.match[2])];
  if (!reason) return answerCallback(ctx);
  await answerCallback(ctx, "Rejecting...");
  await finishManualReject(ctx, admin, Number(ctx.match[1]), reason, "edit");
});

bot.callbackQuery(/^admin_mdnt_(\d+)$/, async (ctx) => {
  const admin = await getCurrentAdminPermission(ctx, "deposits");
  if (!admin) return;
  await answerCallback(ctx);
  const id = Number(ctx.match[1]);
  const chk = await db.checkManualDepositClaim(id, admin.telegram_id).catch(() => ({ ok: false, message: "❌ Deposit request not found." }));
  if (!chk.ok) return respond("reply", ctx, chk.message, { reply_markup: DEP_BACK_KB });
  clearPendingState(admin.telegram_id);
  pendingDepositReason.set(String(admin.telegram_id), id);
  await respond("reply", ctx, `✍️ Type the reason for rejecting deposit request #${id}. The player will see it.\nSend /cancel to stop.`);
});

async function finishManualReject(ctx, admin, id, reason, mode) {
  try {
    const r = await db.rejectManualDeposit(id, admin.telegram_id, reason.en);
    if (!r.success) return respond("reply", ctx, /^⏱/.test(r.message) ? r.message : `❌ ${r.message}`, { reply_markup: DEP_BACK_KB });
    await respond(mode, ctx,
      "❌ *DEPOSIT REQUEST REJECTED*\n\n" +
      `🆔 #${r.request.id}\n` +
      `🧾 Reference: \`${r.request.reference}\`\n` +
      `📝 Reason: ${mdEsc(reason.en)}\n` +
      `👑 Rejected by: *${mdEsc(admin.name || String(admin.telegram_id))}*`,
      { parse_mode: "Markdown", reply_markup: DEP_BACK_KB }
    ).catch(() => {});
    try {
      const uLang = await getLang(r.user.telegramId);
      await respond("send", r.user.telegramId,
        tr(uLang, "dep_rejected_user", r.request.reference, mdEsc(reason[normLang(uLang)] || reason.en)),
        { parse_mode: "Markdown" });
    } catch (e) { console.error("deposit rejected user message error:", e); }
  } catch (err) {
    console.error("Reject manual deposit error:", err);
    await respond("reply", ctx, "❌ Deposit rejection failed.");
  }
}

// the admin typed the amount (approve) or a reject reason for a manual deposit request
async function depositAmountTextHook(ctx, telegramId, text) {
  const key = String(telegramId);
  const amountFor = pendingDepositAmount.get(key);
  const reasonFor = pendingDepositReason.get(key);
  const id = amountFor || reasonFor;
  if (!id) return false;
  if (text.startsWith("/")) {
    pendingDepositAmount.delete(key);
    pendingDepositReason.delete(key);
    if (text.toLowerCase() === "/cancel") { await respond("reply", ctx, `↩️ Stopped. Deposit request #${id} is still in Pending.`, { reply_markup: DEP_BACK_KB }); return true; }
    return false;
  }
  const admin = await getCurrentAdmin(ctx);
  if (!admin || !["main", "deposit"].includes(admin.admin_role)) {
    pendingDepositAmount.delete(key);
    pendingDepositReason.delete(key);
    return false;
  }

  if (reasonFor) {
    const reason = text.trim().replace(/\s+/g, " ").slice(0, 150);
    if (reason.length < 3) { await respond("reply", ctx, "❌ Please type a longer reason, or send /cancel."); return true; }
    pendingDepositReason.delete(key);
    await finishManualReject(ctx, admin, id, { en: reason, am: reason }, "reply");
    return true;
  }

  const amount = Number(text.replace(/,/g, "").replace(/\s*(etb|birr|ብር)\s*$/i, ""));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
    await respond("reply", ctx, "❌ Please type the amount as a number, for example 150. Send /cancel to stop.");
    return true;
  }
  pendingDepositAmount.delete(key);
  try {
    const r = await db.approveManualDeposit(id, admin.telegram_id, amount);
    if (!r.success && r.duplicate) {
      const req = await db.getManualDepositRequest(id);
      return respond("reply", ctx, duplicateWarning(req || { reference: "?" }, r.existing), { parse_mode: "Markdown", reply_markup: { inline_keyboard: rejectReasonKeyboard(id) } }), true;
    }
    if (!r.success) { await respond("reply", ctx, /^⏱/.test(r.message) ? r.message : `❌ ${r.message}`, { reply_markup: DEP_BACK_KB }); return true; }
    await respond("reply", ctx,
      "✅ *DEPOSIT APPROVED*\n\n" +
      `🆔 Request #${r.request.id} → deposit #${r.deposit.id}\n` +
      `👤 Player: *${mdEsc(r.user.name || "Unknown")}*\n` +
      `💰 Amount: *${r.deposit.amount} ETB*\n` +
      `🧾 Reference: \`${r.deposit.reference}\`\n` +
      (r.bonuses.count ? `🎁 Bonuses awarded: *${r.bonuses.count}*\n` : "") +
      `👑 Approved by: *${mdEsc(admin.name || String(admin.telegram_id))}*`,
      { parse_mode: "Markdown", reply_markup: DEP_BACK_KB });
    try {
      await respond("send", r.user.telegramId,
        tr(await getLang(r.user.telegramId), "dep_approved_user", r.deposit.amount, r.wallet.playBalance),
        { parse_mode: "Markdown" });
    } catch (e) { console.error("deposit approved user message error:", e); }
  } catch (err) {
    console.error("Approve manual deposit (typed amount) error:", err);
    await respond("reply", ctx, "❌ Deposit approval failed.");
  }
  return true;
}

// 🧾 Receipt lookup for the main admin: /ref <number> and the Home button (code in ref_lookup.js)
const refLookup = require("../ref_lookup")({ bot, db, getCurrentAdmin, getLang, respond, answerCallback, clearPendingState, denyAccess });

// ============================================================
// ALL TEXT INPUT — SINGLE HANDLER
// ============================================================
//
// IMPORTANT:
// There must be ONLY ONE bot.on("message:text") in this file.
//
// Every text-input flow is routed from here according to the
// user's current pending state.
//
// Priority:
//
// 1. Payment account edit
// 2. Payment account creation
// 3. Admin rejection reason
// 4. Admin user search
// 5. Admin role/statistics search
// 6. Registration
// 7. Deposit SMS
// 8. Withdrawal account
// 9. Withdrawal amount
// 10. Broadcast
//
// If no state belongs to the message, next() is called.
// ============================================================

bot.on(
  "message:text",
  async (ctx, next) => {

    try {

      const telegramId =
        ctx.from.id;

      const text =
        String(
          ctx.message.text || ""
        ).trim();

      if (await nameChangeTextHook(ctx, telegramId, text)) return;   // Statistics > tap name > new name
      if (await gameLookupTextHook(ctx, telegramId, text)) return;          // Statistics > 🎮 Game details > game ID
      if (await removedAccountSearchHook(ctx, telegramId, text)) return;
      if (await refLookup.textHook(ctx, telegramId, text)) return;
      if (await depositAmountTextHook(ctx, telegramId, text)) return;

      // bonus management form (main admin) – state is in the database
      if (await bnTextHook(ctx, telegramId, text)) return;
      if (await rlTextHook(ctx, telegramId, text)) return;

            // ========================================================
      // TRANSFER FLOW
      // ========================================================

      const transfer =
        getTransferState(
          telegramId
        );

      if (transfer) {
        refreshTransferExpiry(
          transfer
        );

        const lang = await getLang(telegramId);

        // ------------------------------------------------------
        // CANCEL TRANSFER
        // ------------------------------------------------------

        if (
          text.toLowerCase() ===
          "/cancel"
        ) {

          delete pendingTransfer[
            telegramId
          ];

          return respond("reply", ctx, 
            tr(lang, "tr_cancelled_plain")
          );
        }


        // ------------------------------------------------------
        // ENTER RECIPIENT PHONE
        // ------------------------------------------------------

        if (
          transfer.state ===
          TRANSFER_STATES.ENTER_PHONE
        ) {

          const phone =
            normalizeAnyPhone(
              text
            );

          if (!phone) {

            return respond("reply", ctx, 
              tr(lang, "tr_phone_invalid"),
              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Prevent sending to ourselves before
           * displaying recipient confirmation.
           */
          const currentUser =
            await db.getUserByTelegramId(
              telegramId
            );

          if (!currentUser) {

            delete pendingTransfer[
              telegramId
            ];

            return respond("reply", ctx, 
              tr(lang, "tr_account_gone")
            );
          }


          /*
           * Find registered recipient.
           */
          let recipient;

          try {

            recipient =
              await db.getTransferRecipient(
                phone
              );

          } catch (err) {

            console.error(
              "Transfer recipient lookup error:",
              err
            );

            return respond("reply", ctx, 
              tr(lang, "tr_phone_verify_fail")
            );
          }


          if (!recipient) {

            return respond("reply", ctx, 
              tr(lang, "tr_recipient_unknown")
            );
          }


          if (
            Number(recipient.user_id) ===
            Number(currentUser.id)
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_self_phone")
            );
          }


          /*
           * Store recipient.
           */
          transfer.receiverPhone =
            phone;

          transfer.receiverUserId =
            recipient.user_id;

          transfer.receiverName =
            recipient.name ||
            tr(lang, "tr_registered_user");

          transfer.receiverTelegramId =
            recipient.telegram_id ||
            null;

          transfer.state =
            TRANSFER_STATES.CONFIRM_RECIPIENT;


          await respond("reply", ctx, 
            tr(lang, "tr_recipient_found", transfer.receiverName, displayAccountNumber(transfer.receiverPhone), getWalletDisplayName(transfer.walletType, lang)),

            {
              parse_mode: "Markdown",
              reply_markup:
                getTransferRecipientKeyboard(lang)
            }
          );

          return;
        }


        // ------------------------------------------------------
        // ENTER AMOUNT
        // ------------------------------------------------------

        if (
          transfer.state ===
          TRANSFER_STATES.ENTER_AMOUNT
        ) {

          /*
           * Only ordinary numeric amounts.
           *
           * Examples:
           * 500
           * 500.50
           * 1,000
           */
          const cleanedAmount =
            text.replace(
              /,/g,
              ""
            );

          if (
            !/^\d+(?:\.\d{1,2})?$/.test(
              cleanedAmount
            )
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_amount_invalid"),
              {
                parse_mode: "Markdown"
              }
            );
          }


          const amount =
            Number(
              cleanedAmount
            );


          if (
            !Number.isFinite(amount) ||
            amount <= 0
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_amount_zero")
            );
          }


          /*
           * Refresh limits immediately before
           * showing confirmation.
           *
           * This catches transfers that may have
           * happened after the wallet-selection step.
           */
          try {

            const user =
              await db.getUserByTelegramId(
                telegramId
              );

            if (!user) {

              delete pendingTransfer[
                telegramId
              ];

              return respond("reply", ctx, 
                tr(lang, "not_found")
              );
            }

            transfer.limits =
              await db.getTransferLimits(
                user.id,
                transfer.walletType
              );

          } catch (err) {

            console.error(
              "Refresh transfer limits error:",
              err
            );

            return respond("reply", ctx, 
              tr(lang, "tr_verify_fail")
            );
          }


          const limits =
            transfer.limits;

          const balance =
            Number(
              limits.balance || 0
            );

          const minimum =
            Number(
              limits.minimum_transfer_amount || 0
            );

          const maximum =
            limits.maximum_transfer_amount === null ||
            limits.maximum_transfer_amount === undefined
              ? null
              : Number(
                  limits.maximum_transfer_amount
                );


          /*
           * Check current balance.
           */
          if (
            amount > balance
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_insufficient_amt", formatTransferAmount(balance), formatTransferAmount(amount)),
              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Minimum.
           */
          if (
            amount < minimum
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_min_amount", formatTransferAmount(minimum)),

              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Maximum per transaction.
           */
          if (
            maximum !== null &&
            amount > maximum
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_max_amount", formatTransferAmount(maximum)),

              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Daily remaining amount.
           */
          if (
            limits.daily &&
            limits.daily.remaining_amount !== null &&
            amount >
              Number(
                limits.daily.remaining_amount
              )
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_amount_limit", tr(lang, "tr_per_daily"), formatTransferAmount(limits.daily.remaining_amount)),

              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Daily remaining count.
           */
          if (
            limits.daily &&
            limits.daily.remaining_count !== null &&
            Number(
              limits.daily.remaining_count
            ) <= 0
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_count_limit", tr(lang, "tr_per_daily"))
            );
          }


          /*
           * Weekly amount.
           */
          if (
            limits.weekly &&
            limits.weekly.remaining_amount !== null &&
            amount >
              Number(
                limits.weekly.remaining_amount
              )
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_amount_limit", tr(lang, "tr_per_weekly"), formatTransferAmount(limits.weekly.remaining_amount)),

              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Weekly count.
           */
          if (
            limits.weekly &&
            limits.weekly.remaining_count !== null &&
            Number(
              limits.weekly.remaining_count
            ) <= 0
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_count_limit", tr(lang, "tr_per_weekly"))
            );
          }


          /*
           * Monthly amount.
           */
          if (
            limits.monthly &&
            limits.monthly.remaining_amount !== null &&
            amount >
              Number(
                limits.monthly.remaining_amount
              )
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_amount_limit", tr(lang, "tr_per_monthly"), formatTransferAmount(limits.monthly.remaining_amount)),

              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Monthly count.
           */
          if (
            limits.monthly &&
            limits.monthly.remaining_count !== null &&
            Number(
              limits.monthly.remaining_count
            ) <= 0
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_count_limit", tr(lang, "tr_per_monthly"))
            );
          }


          /*
           * Quarterly amount.
           */
          if (
            limits.quarterly &&
            limits.quarterly.remaining_amount !== null &&
            amount >
              Number(
                limits.quarterly.remaining_amount
              )
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_amount_limit", tr(lang, "tr_per_quarterly"), formatTransferAmount(limits.quarterly.remaining_amount)),

              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Quarterly count.
           */
          if (
            limits.quarterly &&
            limits.quarterly.remaining_count !== null &&
            Number(
              limits.quarterly.remaining_count
            ) <= 0
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_count_limit", tr(lang, "tr_per_quarterly"))
            );
          }


          /*
           * Yearly amount.
           */
          if (
            limits.yearly &&
            limits.yearly.remaining_amount !== null &&
            amount >
              Number(
                limits.yearly.remaining_amount
              )
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_amount_limit", tr(lang, "tr_per_yearly"), formatTransferAmount(limits.yearly.remaining_amount)),

              {
                parse_mode: "Markdown"
              }
            );
          }


          /*
           * Yearly count.
           */
          if (
            limits.yearly &&
            limits.yearly.remaining_count !== null &&
            Number(
              limits.yearly.remaining_count
            ) <= 0
          ) {

            return respond("reply", ctx, 
              tr(lang, "tr_count_limit", tr(lang, "tr_per_yearly"))
            );
          }


          /*
           * Store amount.
           */
          transfer.amount =
            Math.round(
              amount * 100
            ) / 100;

          transfer.state =
            TRANSFER_STATES.CONFIRM_TRANSFER;

          /*
           * Generate idempotency key only once.
           */
          transfer.idempotencyKey =
            generateTransferIdempotencyKey(
              telegramId,
              transfer.walletType
            );


          /*
           * Confirmation.
           */
          await respond("reply", ctx, 
            tr(lang, "tr_confirm_text", transfer.receiverName, displayAccountNumber(transfer.receiverPhone), getWalletDisplayName(transfer.walletType, lang), formatTransferAmount(transfer.amount), formatTransferAmount(balance), formatTransferAmount(balance - transfer.amount)),

            {
              parse_mode: "Markdown",
              reply_markup:
                getTransferConfirmationKeyboard(lang)
            }
          );

          return;
        }

      }

      // ========================================================
      // COMMANDS
      // ========================================================

      // Do not consume commands inside text-input flows unless
      // that particular flow explicitly supports /cancel.
      //
      // /start, /balance, etc. should continue through the
      // normal command middleware.
      //
      // /cancel is handled below for pending flows.

      // ========================================================
      // 1. PAYMENT ACCOUNT EDIT
      // ========================================================

      const edit =
        pendingAdminAccountEdit[
          telegramId
        ];

      if (edit) {

        const admin =
          await getCurrentAdmin(ctx);

        if (!admin) {

          delete pendingAdminAccountEdit[
            telegramId
          ];

          return denyAccess(ctx);
        }

        // ------------------------------------------------------
        // CANCEL EDIT
        // ------------------------------------------------------

        if (
          text === "/cancel"
        ) {

          delete pendingAdminAccountEdit[
            telegramId
          ];

          return respond("reply", ctx, 
            "❌ Payment account editing cancelled."
          );
        }

        // ------------------------------------------------------
        // EDIT — ACCOUNT NAME
        // ------------------------------------------------------

        if (
          edit.step ===
          "account_name"
        ) {

          if (!text) {

            return respond("reply", ctx, 
              "❌ Account name cannot be empty."
            );

          }

          if (
            text.length > 100
          ) {

            return respond("reply", ctx, 
              "❌ Account name cannot exceed 100 characters."
            );

          }

          edit.accountName =
            text.substring(
              0,
              100
            );

          edit.step =
            "account_number";

          const isMobile =
            String(
              edit.paymentTypeName || ""
            )
              .trim()
              .toLowerCase() ===
              "mobile" ||

            String(
              edit.paymentTypeAmharicName || ""
            ).trim() === "ሞባይል";

          return respond("reply", ctx, 

            "✏️ *ACCOUNT NAME UPDATED*\n\n" +

            `👤 Name: *${edit.accountName}*\n\n` +

            `📱 Current account number: \`${displayAccountNumber(edit.accountNumber)}\`\n\n` +

            (
              isMobile
                ? "Enter the new *mobile account number*."
                : "Enter the new *account number*."
            ),

            {
              parse_mode:
                "Markdown",

              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text:
                        "✅ Keep Current",

                      callback_data:
                        `admin_account_edit_keep_number_${edit.accountId}`
                    }
                  ],
                  [
                    {
                      text:
                        "❌ Cancel",

                      callback_data:
                        "admin_account_edit_cancel"
                    }
                  ]
                ]
              }

            }

          );
        }

        // ------------------------------------------------------
        // EDIT — ACCOUNT NUMBER
        // ------------------------------------------------------

        if (
          edit.step ===
          "account_number"
        ) {

          if (!text) {

            return respond("reply", ctx, 
              "❌ Account number cannot be empty."
            );

          }

          const normalizedAccountNumber =
            normalizePaymentAccountNumber(
              text,
              edit.paymentTypeName,
              edit.paymentTypeAmharicName
            );

          if (
            !normalizedAccountNumber
          ) {

            return respond("reply", ctx, 
              "❌ Invalid account number.\n\n" +
              "Please enter a valid account number."
            );

          }

          if (
            normalizedAccountNumber.length >
            100
          ) {

            return respond("reply", ctx, 
              "❌ Account number cannot exceed 100 characters."
            );

          }

          edit.accountNumber =
            normalizedAccountNumber;

          edit.step =
            "balance";

          return respond("reply", ctx, 

            "✏️ *ACCOUNT NUMBER UPDATED*\n\n" +

            `👤 Name: *${edit.accountName}*\n` +

            `📱 Account: \`${displayAccountNumber(edit.accountNumber)}\`\n\n` +

            `💰 Current balance: *${edit.balance} ETB*\n\n` +

            "Enter the new balance in ETB.",

            {
              parse_mode:
                "Markdown",

              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text:
                        "✅ Keep Current",

                      callback_data:
                        `admin_account_edit_keep_balance_${edit.accountId}`
                    }
                  ],
                  [
                    {
                      text:
                        "❌ Cancel",

                      callback_data:
                        "admin_account_edit_cancel"
                    }
                  ]
                ]
              }

            }

          );
        }

        // ------------------------------------------------------
        // EDIT — BALANCE
        // ------------------------------------------------------

        if (
          edit.step ===
          "balance"
        ) {

          const balance =
            Number(
              text.replace(
                /,/g,
                ""
              )
            );

          if (
            !Number.isFinite(balance) ||
            balance < 0
          ) {

            return respond("reply", ctx, 

              "❌ Invalid balance.\n\n" +

              "Please enter a number greater than or equal to 0.\n\n" +

              "Examples:\n" +
              "`0`\n" +
              "`5000`\n" +
              "`12500.50`",

              {
                parse_mode:
                  "Markdown"
              }

            );

          }

          edit.balance =
            balance;

          edit.step =
            "confirm";

          return showAdminAccountEditConfirmation(
            ctx,
            edit
          );
        }

        return;
      }


      // ========================================================
      // 2. ADD PAYMENT ACCOUNT
      // ========================================================

      const account =
        pendingAdminAccount[
          telegramId
        ];

      if (account) {

        const admin =
          await getCurrentAdmin(ctx);

        if (!admin) {

          delete pendingAdminAccount[
            telegramId
          ];

          return denyAccess(ctx);

        }

        // ------------------------------------------------------
        // CANCEL
        // ------------------------------------------------------

        if (
          text === "/cancel"
        ) {

          delete pendingAdminAccount[
            telegramId
          ];

          return respond("reply", ctx, 
            "❌ Payment account creation cancelled."
          );

        }

        // ------------------------------------------------------
        // ACCOUNT NAME
        // ------------------------------------------------------

        if (
          account.step ===
          "account_name"
        ) {

          if (!text) {

            return respond("reply", ctx, 
              "❌ Account name cannot be empty.\n\n" +
              "Please enter the account name:"
            );

          }

          if (
            text.length > 100
          ) {

            return respond("reply", ctx, 
              "❌ Account name is too long.\n\n" +
              "Please enter a name with 100 characters or fewer:"
            );

          }

          account.accountName =
            text.substring(
              0,
              100
            );

          account.step =
            "account_number";

          const isMobile =
            String(
              account.paymentTypeName || ""
            )
              .trim()
              .toLowerCase() ===
              "mobile" ||

            String(
              account.paymentTypeAmharicName || ""
            ).trim() === "ሞባይል";

          if (isMobile) {

            return respond("reply", ctx, 

              "📱 Please enter the *mobile account number*.\n\n" +

              "Examples:\n" +
              "`0912345678`\n" +
              "`+251912345678`\n" +
              "`251912345678`\n\n" +

              "The number will be normalized to `+251...`.",

              {
                parse_mode:
                  "Markdown"
              }

            );

          }

          return respond("reply", ctx, 

            "💳 Please enter the *account number*.\n\n" +
            "The account number will be saved as entered.",

            {
              parse_mode:
                "Markdown"
            }

          );

        }

        // ------------------------------------------------------
        // ACCOUNT NUMBER
        // ------------------------------------------------------

        if (
          account.step ===
          "account_number"
        ) {

          if (!text) {

            return respond("reply", ctx, 
              "❌ Account number cannot be empty.\n\n" +
              "Please enter the account number:"
            );

          }

          const normalizedAccountNumber =
            normalizePaymentAccountNumber(
              text,
              account.paymentTypeName,
              account.paymentTypeAmharicName
            );

          const isMobile =
            String(
              account.paymentTypeName || ""
            )
              .trim()
              .toLowerCase() ===
              "mobile" ||

            String(
              account.paymentTypeAmharicName || ""
            ).trim() === "ሞባይል";

          if (
            isMobile &&
            !normalizedAccountNumber
          ) {

            return respond("reply", ctx, 

              "❌ Invalid Ethiopian mobile number.\n\n" +

              "Please enter a valid number such as:\n" +
              "`0912345678`\n" +
              "`+251912345678`\n" +
              "`251912345678`",

              {
                parse_mode:
                  "Markdown"
              }

            );

          }

          if (
            !normalizedAccountNumber
          ) {

            return respond("reply", ctx, 
              "❌ Invalid account number.\n\n" +
              "Please enter the account number again."
            );

          }

          account.accountNumber =
            normalizedAccountNumber;

          account.step =
            "initial_balance";

          return respond("reply", ctx, 

            "💰 Please enter the *initial balance* in ETB.\n\n" +

            "Example:\n" +
            "`0`\n" +
            "`5000`\n" +
            "`12500.50`",

            {
              parse_mode:
                "Markdown"
            }

          );

        }

        // ------------------------------------------------------
        // INITIAL BALANCE
        // ------------------------------------------------------

        if (
          account.step ===
          "initial_balance"
        ) {

          const initialBalance =
            Number(
              text.replace(
                /,/g,
                ""
              )
            );

          if (
            !Number.isFinite(
              initialBalance
            ) ||
            initialBalance < 0
          ) {

            return respond("reply", ctx, 

              "❌ Invalid balance.\n\n" +

              "Please enter a number greater than or equal to 0.\n\n" +

              "Example:\n" +
              "`0`\n" +
              "`5000`\n" +
              "`12500.50`",

              {
                parse_mode:
                  "Markdown"
              }

            );

          }

          try {

            const result =
              await db.createPaymentAccount(

                account.paymentMethodId,

                account.accountName,

                account.accountNumber,

                initialBalance

              );

            if (
              !result ||
              result.success !== true
            ) {

              return respond("reply", ctx, 
                `❌ ${
                  result?.message ||
                  "Could not create payment account."
                }`
              );

            }

            delete pendingAdminAccount[
              telegramId
            ];

            const createdAccount =
              result.account;

            return respond("reply", ctx, 

              "✅ *PAYMENT ACCOUNT CREATED*\n\n" +

              `💳 Method: *${
                createdAccount.pm_amharic_name ||
                createdAccount.pm_name
              }*\n` +

              `📂 Type: *${
                createdAccount.pt_amharic_name ||
                createdAccount.pt_name ||
                "-"
              }*\n` +

              `👤 Name: *${createdAccount.account_name}*\n` +

              `🧾 First: *${createdAccount.first_name || "-"}* · Middle: *${createdAccount.middle_name || "-"}* · Last: *${createdAccount.last_name || "-"}*\n` +

              `📱 Account: \`${displayAccountNumber(createdAccount.account_number)}\`\n` +

              `💰 Initial Balance: *${createdAccount.balance} ETB*\n` +

              "📌 Status: 🟢 *Active*",

              {
                parse_mode:
                  "Markdown",

                reply_markup: {
                  inline_keyboard: [
                    [
                      {
                        text:
                          "💳 Accounts",

                        callback_data:
                          "admin_accounts"
                      }
                    ],
                    [
                      {
                        text:
                          "🏠 Home",

                        callback_data:
                          "admin_home"
                      }
                    ]
                  ]
                }
              }

            );

          } catch (err) {

            console.error(
              "Create payment account error:",
              err
            );

            return respond("reply", ctx, 
              "❌ Could not create the payment account.\n\n" +
              "Please try again."
            );

          }

        }

        return;
      }


      // ========================================================
      // 3. ADMIN WITHDRAWAL REJECTION REASON
      // ========================================================

      const reject =
        pendingAdminReject[
          telegramId
        ];

      if (reject) {

        const admin =
          await getCurrentAdmin(ctx);

        if (!admin) {

          delete pendingAdminReject[
            telegramId
          ];

          return denyAccess(ctx);

        }

        if (
          text === "/cancel"
        ) {

          delete pendingAdminReject[
            telegramId
          ];

          return respond("reply", ctx, 
            "❌ Withdrawal rejection cancelled."
          );

        }

        if (!text) {

          return respond("reply", ctx, 
            "❌ Please enter a rejection reason."
          );

        }

        if (
          text.length < 2
        ) {

          return respond("reply", ctx, 
            "❌ Please provide a valid rejection reason."
          );

        }

        const withdrawalId =
          reject.withdrawalId;

        const reason =
          text.substring(
            0,
            500
          );

        delete pendingAdminReject[
          telegramId
        ];

        try {

          const result =
            await db.rejectWithdrawal(
              withdrawalId,
              admin.telegram_id,
              reason
            );

          if (
            !result ||
            !result.success
          ) {

            return respond("reply", ctx, 
              `❌ ${
                result?.message ||
                "Withdrawal rejection failed."
              }`
            );

          }

          await respond("reply", ctx, 

            "❌ *WITHDRAWAL REJECTED*\n\n" +

            `🆔 #${withdrawalId}\n` +

            `👤 User: *${
              result.user_name ||
              reject.withdrawal.name ||
              "Unknown"
            }*\n` +

            `💰 Amount: *${
              result.amount ||
              reject.withdrawal.amount
            } ETB*\n\n` +

            `📝 Reason:\n${reason}\n\n` +

            `👑 Rejected by: ${
              admin.name ||
              admin.telegram_id
            }`,

            {
              parse_mode:
                "Markdown"
            }

          );

          try {

            await respond("send", 

              reject.withdrawal.telegram_id,

              tr(await getLang(reject.withdrawal.telegram_id), "wd_rejected_user", result.amount || reject.withdrawal.amount, reason),

              {
                parse_mode:
                  "Markdown"
              }

            );

          } catch (notifyError) {

            console.error(
              "Rejection notification error:",
              notifyError
            );

          }

          return showPendingWithdrawals(
            ctx
          );

        } catch (err) {

          console.error(
            "Withdrawal rejection error:",
            err
          );

          return respond("reply", ctx, 
            "❌ Withdrawal rejection failed."
          );

        }

      }


      // ========================================================
      // 4. ADMIN MANAGE USER
      // ========================================================

      const userSearchState =
        pendingAdminUserSearch.get(
          telegramId
        );

      if (
        userSearchState &&
        userSearchState.step ===
          "waiting_phone"
      ) {

        const admin =
          await db.getAdminByTelegramId(
            telegramId
          );

        if (
          !admin ||
          admin.admin_role !==
            "main"
        ) {

          pendingAdminUserSearch.delete(
            telegramId
          );

          return denyAccess(ctx);

        }

        const user =
          await db.getUserByPhoneForAdmin(
            text
          );

        if (!user) {

          return respond("reply", ctx, 

            `❌ *User not found*\n\n` +

            `📱 Phone: \`${text}\`\n\n` +

            "Please send another phone number or press Cancel.",

            {
              parse_mode:
                "Markdown",

              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text:
                        "🏠 Home",

                      callback_data:
                        "admin_home"
                    }
                  ],
                  [
                    {
                      text:
                        "❌ Cancel",

                      callback_data:
                        "admin_manage_user_cancel"
                    }
                  ]
                ]
              }

            }

          );

        }

        if (
          String(
            user.telegram_id
          ) ===
          String(
            telegramId
          )
        ) {

          return respond("reply", ctx, 
            "⚠️ You cannot block or unblock your own admin account."
          );

        }

        pendingAdminUserSearch.delete(
          telegramId
        );

        // full user card: wallets, deposit/withdrawal counts, bonus total, history buttons
        const card = await adminUserCard(user);

        return respond("reply", ctx, card.text, {
          parse_mode: "Markdown",
          reply_markup: { inline_keyboard: card.keyboard }
        });

      }


      // ========================================================
      // 5. ADMIN ROLE / USER FINANCIAL STATISTICS SEARCH
      // ========================================================

      const roleSearchState =
        pendingAdminRoleSearch.get(
          telegramId
        );

      if (
        roleSearchState
      ) {

        // ------------------------------------------------------
        // MANAGE ADMIN
        // ------------------------------------------------------

        if (
          roleSearchState.step ===
          "waiting_phone"
        ) {

          const admin =
            await db.getAdminByTelegramId(
              telegramId
            );

          if (
            !admin ||
            admin.admin_role !==
              "main"
          ) {

            pendingAdminRoleSearch.delete(
              telegramId
            );

            return denyAccess(ctx);

          }

          const user =
            await db.getUserByPhoneForAdmin(
              text
            );

          if (!user) {

            return respond("reply", ctx, 

              `❌ *User not found*\n\n` +

              `📱 Phone: \`${text}\`\n\n` +

              "Please send another phone number or press Cancel.",

              {
                parse_mode:
                  "Markdown",

                reply_markup: {
                  inline_keyboard: [
                    [
                      {
                        text:
                          "🏠 Home",

                        callback_data:
                          "admin_home"
                      }
                    ],
                    [
                      {
                        text:
                          "❌ Cancel",

                        callback_data:
                          "admin_manage_admins_cancel"
                      }
                    ]
                  ]
                }
              }

            );

          }

          if (
            String(
              user.telegram_id
            ) ===
            String(
              telegramId
            )
          ) {

            return respond("reply", ctx, 
              "⚠️ You cannot change your own admin role."
            );

          }

          pendingAdminRoleSearch.delete(
            telegramId
          );

          const keyboard = [
            [
              {
                text:
                  "👑 Main Admin",

                callback_data:
                  `set_admin_main_${user.id}`
              }
            ],
            [
              {
                text:
                  "📊 Statistics Admin",

                callback_data:
                  `set_admin_statistics_${user.id}`
              }
            ],
            [
              {
                text:
                  "💸 Withdrawal Admin",

                callback_data:
                  `set_admin_withdrawal_${user.id}`
              }
            ],
            [
              {
                text:
                  "📥 Deposit Admin",

                callback_data:
                  `set_admin_deposit_${user.id}`
              }
            ],
            [
              {
                text:
                  "📢 Broadcast Admin",

                callback_data:
                  `set_admin_broadcast_${user.id}`
              }
            ]
          ];

          if (
            user.is_admin ===
            true
          ) {

            keyboard.push([
              {
                text:
                  "🚫 Remove Admin Rights",

                callback_data:
                  `remove_admin_${user.id}`
              }
            ]);

          }

          keyboard.push([
            {
              text:
                "👑 Manage Another Admin",

              callback_data:
                "admin_manage_admins"
            }
          ]);

          keyboard.push([
            {
              text:
                "🏠 Home",

              callback_data:
                "admin_home"
            }
          ]);

          const currentRole =
            user.is_admin
              ? (
                  user.admin_role ===
                    "main"
                    ? "👑 Main Admin"
                    : user.admin_role ===
                      "statistics"
                    ? "📊 Statistics Admin"
                    : user.admin_role ===
                      "withdrawal"
                    ? "💸 Withdrawal Admin"
                    : user.admin_role ===
                      "broadcast"
                    ? "📢 Broadcast Admin"
                    : user.admin_role ===
                      "deposit"
                    ? "📥 Deposit Admin"
                    : "Admin"
                )
              : "👤 Normal User";

          return respond("reply", ctx, 

            `👑 *MANAGE ADMIN*\n\n` +

            `👤 Name: *${
              user.name ||
              "Unknown"
            }*\n` +

            `📱 Phone: \`${
              displayAccountNumber(user.phone ||
              text)
            }\`\n` +

            `🔐 Current Role: *${currentRole}*\n\n` +

            "Select the new admin role:",

            {
              parse_mode:
                "Markdown",

              reply_markup: {
                inline_keyboard:
                  keyboard
              }
            }

          );

        }


        // ------------------------------------------------------
        // USER FINANCIAL STATISTICS
        // ------------------------------------------------------

        if (
          roleSearchState.step ===
          "financial_statistics_phone"
        ) {

          const admin =
            await db.getAdminByTelegramId(
              telegramId
            );

          if (
            !admin ||
            (
              admin.admin_role !==
                "main" &&
              admin.admin_role !==
                "statistics"
            )
          ) {

            pendingAdminRoleSearch.delete(
              telegramId
            );

            return denyAccess(ctx);

          }

          const user =
            await db.getUserByPhoneForAdmin(
              text
            );

          if (!user) {

            return respond("reply", ctx, 
              "❌ User not found.\n\n" +
              "Please send a valid registered phone number."
            );

          }

          const stats =
            await db.getUserFinancialStatistics(
              user.id
            );

          pendingAdminRoleSearch.delete(
            telegramId
          );

          const message =

            `👤 *USER FINANCIAL STATISTICS*\n\n` +

            `👤 Name: *${
              user.name ||
              "Unknown"
            }*\n` +

            `📱 Phone: \`${
              displayAccountNumber(user.phone ||
              text)
            }\`\n\n` +

            `💎 *Deposits*\n` +
            statLine("⏳ Pending", stats.pendingDepositAmount, stats.pendingDepositCount, stats.pendingDepositUnknown) +
            statLine("✅ Approved", stats.approvedDepositAmount, stats.approvedDepositCount) +
            statLine("❌ Rejected", stats.rejectedDepositAmount, stats.rejectedDepositCount, stats.rejectedDepositUnknown) +
            `\n🏧 *Withdrawals*\n` +
            statLine("⏳ Pending", stats.pendingWithdrawalAmount, stats.pendingWithdrawalCount) +
            statLine("✅ Approved", stats.approvedWithdrawalAmount, stats.approvedWithdrawalCount) +
            statLine("❌ Rejected", stats.rejectedWithdrawalAmount, stats.rejectedWithdrawalCount) +
            (
              stats.pendingDepositUnknown + stats.rejectedDepositUnknown > 0
                ? `\n_❔ = requests from before amounts were saved (amount unknown, counted but not in the ETB total)._`
                : ""
            );

          return respond("reply", ctx, 

            message,

            {
              parse_mode:
                "Markdown",

              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text:
                        "👤 Search Another User",

                      callback_data:
                        "admin_user_financial_statistics"
                    }
                  ],
                  [
                    {
                      text:
                        "⬅️ Statistics",

                      callback_data:
                        "admin_statistics_menu"
                    },
                    {
                      text:
                        "🏠 Home",

                      callback_data:
                        "admin_home"
                    }
                  ]
                ]
              }

            }

          );

        }

      }


      // ========================================================
      // 6. REGISTRATION: handled by the contact button (message:contact) - no name / phone typing any more
      // ========================================================


      // ========================================================
      // 7. DEPOSIT SMS
      // ========================================================

      const deposit =
        pendingDeposit[
          telegramId
        ];

      if (
        deposit
      ) {

        if (
          text.startsWith("/")
        ) {

          return next();

        }

        try {

          const paymentMethod =
            ctx.session.paymentMethod;

          const paymentType =
            ctx.session.paymentType;

          const dLang = await getLang(telegramId);

          // deposit approval mode = manual: no links.et check, a deposit admin checks the reference by hand
          const depositModes = await getApprovalModesSafe();
          if (depositModes.deposit === "manual") {
            return handleManualDepositText(ctx, telegramId, text, dLang);
          }

          await respond("reply", ctx, 
            tr(dLang, "dep_received")
          );
          const result = await processDeposit(
          text,
          paymentMethod.name,
          paymentMethod.amharicName,
          paymentType.name,
          paymentType.amharicName
        );

        if (result.timeout) {
          return await respond("reply", ctx, result.errorKey ? tr(dLang, result.errorKey) : result.errorMessage);
          
        }
        
        if (!result.success) {
          return await respond("reply", ctx, tr(dLang, "dep_receipt_missing"));
          
        }


         // const result = await processDeposit( text, paymentMethod.name, paymentMethod.amharicName, paymentType.name, paymentType.amharicName);

          if (result && result.success)
          {

            const receipt =
              result.result.receipt;

            if (!receipt || !receipt.payerName) {

              return respond("reply", ctx, 
                tr(dLang, "dep_receipt_info_missing")
              );

            }

            // extra safety checks (status, age, optional payer match / amount limit) before any money moves
            const depositUser = await db.getUserByTelegramId(telegramId);
            const rejectReason = checkReceiptForDeposit(receipt, depositUser);
            if (rejectReason) {
              console.warn(`[deposit] refused for ${telegramId}, receipt ${receipt.receiptNo}: ${rejectReason}`);
              let refusal = tr(dLang, "dep_refused");
              if (depositUser?.is_admin === true && depositUser?.admin_role === "main") {
                refusal += "\n\n" + rejectReason;
              }
              return respond("reply", ctx, refusal);
            }

            const result2 =
              await db.approveDeposit(
                receipt,
                telegramId
              );

            if (result2.success)
             {
              alertAutoDeposit(telegramId, depositUser, receipt, result2, ctx.session.paymentMethod);   // 📥 deposit alert (if ON)
              clearPendingState(
                telegramId
              );

              return respond("reply", ctx, 

                tr(dLang, "dep_success", receipt.settledAmount),

                {
                  parse_mode:
                    "Markdown"
                }

              );

            }
            let mess = tr(dLang, "dep_failed");
            try {
              const chkUser = await db.getUserByTelegramId(telegramId);
              if (chkUser?.is_admin === true && chkUser?.admin_role === "main") {
                mess = mess + "\n\n" + (result2.errorMessage || "");
              }
            } catch (_) {}

            return respond("reply", ctx, 
              mess
            );

          }

          return respond("reply", ctx, 
            tr(dLang, "dep_bad_sms")
          );

        } catch (err) {

          console.error(
            "Deposit processing error:",
            err
          );
          const eLang = await getLang(telegramId);
          const blockedFeature = db.parseFeatureDisabled(err);
          if (blockedFeature) {
            return respond("reply", ctx, restrictionText(blockedFeature.feature, blockedFeature.scope, eLang));
          }
          return respond("reply", ctx, tr(eLang, "dep_verify_fail"));
        }

      }
      // ========================================================
      // 8. WITHDRAWAL — ACCOUNT NUMBER
      // ========================================================

    const withdrawal =  pendingWithdrawal[telegramId];
      
      

      if (
        withdrawal &&
        withdrawal.step ===
          "account"
      ) {

        if (
          text.startsWith("/")
        ) {

          return next();

        }

        const accountNumber =
          text.replace(
            /[\s\-()]/g,
            ""
          );

        if (
          !accountNumber
        ) {

          return respond("reply", ctx, 
            await T(ctx, "wd_account_invalid")
          );

        }

        if (
          accountNumber.length >
          30
        ) {

          return respond("reply", ctx, 
            await T(ctx, "wd_account_too_long")
          );

        }
        

pendingWithdrawal[telegramId] = {
  ...withdrawal,
  step: "name",
  accountNumber
};

        return respond("reply", ctx, 

          tr(await getLang(telegramId).catch(() => null), "wd_account_ok_ask_name", displayAccountNumber(accountNumber)),

          {
            parse_mode:
              "Markdown"
          }

        );

      }


      // ========================================================
      // 8b. WITHDRAWAL — NAME OF THE ACCOUNT / PHONE OWNER
      // ========================================================

      if (
        withdrawal &&
        withdrawal.step === "name"
      ) {

        if (text.startsWith("/")) {
          return next();
        }

        const wLang = await getLang(telegramId).catch(() => null);
        const accountName = text.trim().replace(/\s+/g, " ");

        if (accountName.length > 100) {
          return respond("reply", ctx, tr(wLang, "wd_name_too_long"));
        }

        // letters (any language) + space . ' -   - no digits, at least 2 characters
        if (!/^[\p{L}\p{M}][\p{L}\p{M}\s.'’\-]*$/u.test(accountName) || accountName.length < 2) {
          return respond("reply", ctx, tr(wLang, "wd_name_invalid"));
        }

        pendingWithdrawal[telegramId] = {
          ...withdrawal,
          step: "amount",
          accountName
        };

        return respond("reply", ctx, 
          tr(wLang, "wd_name_ok_ask_amount", mdEsc(accountName)),
          { parse_mode: "Markdown" }
        );

      }


      // ========================================================
      // 9. WITHDRAWAL — AMOUNT
      // ========================================================

      if (
        withdrawal &&
        withdrawal.step ===
          "amount"
      ) {

        if (
          text.startsWith("/")
        ) {

          return next();

        }

        try {

          const amount =
            Number(text);

          if (
            !Number.isFinite(
              amount
            ) ||
            amount <= 0
          ) {

            return respond("reply", ctx, 
              await T(ctx, "wd_amount_invalid")
            );

          }

          // limits from the admin's withdrawal rule for the chosen payment method
          const wdLimits =
            await db.getWithdrawalLimits(withdrawal.paymentMethodId);

          if (
            amount < wdLimits.min
          ) {

            return respond("reply", ctx, 
              await T(ctx, "wd_amount_min", wdLimits.min)
            );

          }

          if (
            wdLimits.max !== null &&
            amount > wdLimits.max
          ) {

            return respond("reply", ctx, 
              await T(ctx, "wd_amount_max", wdLimits.max)
            );

          }

          const user =
            await db.getUserByTelegramId(
              telegramId
            );

          if (!user) {

            clearPendingState(
  ctx.from.id
);

            return respond("reply", ctx, 
              await T(ctx, "not_found")
            );

          }

          const walletRow = await db.getUserWalletBalances(telegramId);
          const userBalance =
            Number(
              walletRow?.main_balance || 0
            );

          if (
            amount >
            userBalance
          ) {

            return respond("reply", ctx, 

              await T(ctx, "wd_insufficient", userBalance, amount)

            );

          }

          const result =
            await db.createWithdrawal(

              telegramId,

              withdrawal.paymentMethodId,

              withdrawal.accountNumber,

              amount,

              withdrawal.accountName

            );

          if (
            !result.success
          ) {

            return respond("reply", ctx, 
              result.code === "FEATURE_DISABLED"
                ? restrictionText(result.feature, result.scope, await getLang(telegramId))
                : result.code === "WITHDRAW_BLOCKED"
                  ? await T(ctx, "wd_blocked_" + String(result.reason || "").toLowerCase(), result.detail)
                  : `❌ ${result.message}`
            );

          }

          delete pendingWithdrawal[telegramId];

          // withdraw approval mode = auto: the bot approves safe requests itself (the player gets the approval message)
          if (await handleNewWithdrawalApproval(result)) {
            return;
          }

          return respond("reply", ctx, 

            await T(ctx, "wd_received", pmName(withdrawal.paymentMethod, await getLang(telegramId)), withdrawal.accountNumber, mdEsc(withdrawal.accountName), amount),

            {
              parse_mode:
                "Markdown"
            }

          );

        } catch (err) {

          console.error(
            "Withdrawal amount error:",
            err
          );

          return respond("reply", ctx, 
            await T(ctx, "wd_process_fail")
          );

        }

      }


      

// ========================================================
// 10. BROADCAST
// ========================================================

const admin =
  await getCurrentAdmin(ctx);

if (admin) {

  const adminTelegramId =
    admin.telegram_id;

  const draft =
    await db.getBroadcastDraft(
      adminTelegramId
    );

  // --------------------------------------------------------
  // BROADCAST CANCEL
  // --------------------------------------------------------

  if (
    text === "/cancel" &&
    draft
  ) {

      pendingBroadcastRecipient.delete(
    adminTelegramId
  );

    await db.deleteBroadcastDraft(
      adminTelegramId
    );

    return respond("reply", ctx, 
      "❌ Broadcast cancelled."
    );
  }

  // --------------------------------------------------------
  // DO NOT INTERCEPT ADMIN REJECTION
  // --------------------------------------------------------

  if (
    pendingAdminReject[
      adminTelegramId
    ]
  ) {
    return next();
  }

  if (draft) {
    // ============================================================
// BROADCAST SPECIFIC RECIPIENT PHONE
// ============================================================

if (
  draft &&
  draft.status ===
    "waiting_broadcast_phone"
) {

  const phone =
    text.trim();

  if (
    phone === "/cancel"
  ) {

    pendingBroadcastRecipient.delete(
      adminTelegramId
    );

    await db.updateBroadcastStatus(
      adminTelegramId,
      "preview"
    );

    return respond("reply", ctx, 
      "❌ Specific-person broadcast cancelled.\n\n" +
      "The broadcast draft is still available."
    );
  }

  const user =
    await db.getUserByPhone(
      phone
    );

  if (!user) {

    return respond("reply", ctx, 
      "❌ *User not found.*\n\n" +
      "Make sure the phone number is registered and the account is active.\n\n" +
      "Example:\n" +
      "`0912345678`\n\n" +
      "or\n" +
      "`+251912345678`",
      {
        parse_mode: "Markdown"
      }
    );
  }

  // ----------------------------------------------------------
  // SAVE RECIPIENT IN ADMIN STATE
  // ----------------------------------------------------------

  pendingBroadcastRecipient.set(
    adminTelegramId,
    {
      step: "confirm",
      userTelegramId:
        user.telegram_id,
      userId:
        user.id,
      phone:
        user.phone,
      name:
        user.name
    }
  );

  await db.updateBroadcastStatus(
    adminTelegramId,
    "specific_recipient_confirm"
  );

  return respond("reply", ctx, 
    "👤 *Recipient Found*\n\n" +
    `👤 Name: *${mdEsc(user.name || "Unknown")}*\n` +
    `📱 Phone: \`${displayAccountNumber(user.phone || phone)}\`\n\n` +
    "Do you want to send the broadcast to this person?",
    {
      parse_mode: "Markdown",
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "✅ SEND",
              callback_data:
                "broadcast_specific_confirm"
            }
          ],
          [
            {
              text: "❌ CANCEL",
              callback_data:
                "broadcast_cancel_specific"
            }
          ]
        ]
      }
    }
  );
}

    // ------------------------------------------------------
    // MESSAGE
    // ------------------------------------------------------

    if (
      draft.status ===
      "waiting_message"
    ) {

      await db.updateBroadcastMessage(
        adminTelegramId,
        text
      );

      await respond("reply", ctx, 
        "✅ Message received."
      );

      return continueBroadcastBuilder(
        ctx,
        adminTelegramId
      );
    }


    // ------------------------------------------------------
    // AMHARIC MESSAGE (optional)
    // ------------------------------------------------------

    if (
      draft.status ===
      "waiting_message_am"
    ) {

      const skipped = text.trim().toLowerCase() === "/skip";

      await db.updateBroadcastMessageAm(
        adminTelegramId,
        skipped ? "" : text
      );

      await respond("reply", ctx, 
        skipped
          ? "⏭ Skipped - everyone gets the English text."
          : "✅ Amharic message received."
      );

      return continueBroadcastBuilder(
        ctx,
        adminTelegramId
      );
    }


    // ------------------------------------------------------
    // BUTTON TITLE
    // ------------------------------------------------------

    if (
      draft.status ===
      "waiting_button_title"
    ) {

      const buttonTitle =
        text.trim();

      if (!buttonTitle) {
        return respond("reply", ctx, 
          "❌ Button title cannot be empty."
        );
      }

      if (
        buttonTitle.length > 64
      ) {
        return respond("reply", ctx, 
          "❌ Button title must be 64 characters or fewer."
        );
      }

      await db.updateBroadcastButtonTitle(
        adminTelegramId,
        buttonTitle
      );

      await respond("reply", ctx, 
        "✅ Play button title saved."
      );

      return continueBroadcastBuilder(
        ctx,
        adminTelegramId
      );
    }

  }
}

      // ========================================================
      // NOTHING CLAIMED THIS MESSAGE
      // ========================================================

      return next();

    } catch (err) {

      console.error(
        "Unified message:text handler error:",
        err
      );

      return next();

    }

  }
);


// ============================================================
// BROADCAST CONFIRM
// ============================================================

bot.callbackQuery(
  "broadcast_confirm",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(
        ctx
      );

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const adminTelegramId =
      admin.telegram_id;

    const draft =
      await db.getBroadcastDraft(
        adminTelegramId
      );

    if (!draft) {
      return respond("edit", ctx, 
        "❌ Broadcast draft not found."
      );
    }

    // --------------------------------------------------------
    // SECURITY / VALIDATION
    // --------------------------------------------------------

    if (
      !isBroadcastDraftComplete(
        draft
      )
    ) {
      return respond("edit", ctx, 
        "❌ Broadcast information is incomplete."
      );
    }

    const users =
      await db.getAllActiveUsers();

    await respond("edit", ctx, 
      `📢 Broadcasting...\n\n` +
      `👥 Users: ${users.length}\n\n` +
      `⏳ Please wait...`
    );

    let sent = 0;
    let failed = 0;

    // --------------------------------------------------------
    // SEND TO EVERY USER
    // --------------------------------------------------------

    for (
      const user of users
    ) {

      try {

        const userLang = normLang(user.language);
        const userText = broadcastTextFor(draft, userLang);

        const replyMarkup =
          getBroadcastKeyboard(
            draft,
            user.telegram_id,
            userLang
          );

        // ----------------------------------------------------
        // IMAGE BROADCAST
        // ----------------------------------------------------

        if (
          draft.include_image === true
        ) {

          await respond("photo", 
            user.telegram_id,
            draft.image_url,
            {
              caption:
                draft.include_text === true
                  ? userText
                  : undefined,

              reply_markup:
                replyMarkup
            }
          );

        }

        // ----------------------------------------------------
        // TEXT-ONLY BROADCAST
        // ----------------------------------------------------

        else if (
          draft.include_text === true
        ) {

          await respond("send", 
            user.telegram_id,
            userText,
            {
              reply_markup:
                replyMarkup
            }
          );

        }

        sent++;

        // Small delay between users
        await new Promise(
          resolve =>
            setTimeout(
              resolve,
              40
            )
        );

      } catch (err) {

        failed++;

        console.error(
          `❌ Failed to send to ${user.telegram_id}:`,
          err.description ||
          err.message
        );
      }
    }

    // --------------------------------------------------------
    // DELETE DRAFT
    // --------------------------------------------------------

    await db.deleteBroadcastDraft(
      adminTelegramId
    );

    // --------------------------------------------------------
    // RESULT
    // --------------------------------------------------------

    await respond("reply", ctx, 
      `📢 *Broadcast completed!*\n\n` +
      `👥 Total: ${users.length}\n` +
      `✅ Sent: ${sent}\n` +
      `❌ Failed: ${failed}`,
      {
        parse_mode: "Markdown"
      }
    );
  }
);



// ============================================================
// BROADCAST TO SPECIFIC PERSON
// ============================================================

bot.callbackQuery(
  "broadcast_specific",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const adminTelegramId =
      admin.telegram_id;

    const draft =
      await db.getBroadcastDraft(
        adminTelegramId
      );

    if (!draft) {
      return respond("reply", ctx, 
        "❌ Broadcast draft not found."
      );
    }

    if (!isBroadcastDraftComplete(draft)) {
      return respond("reply", ctx, 
        "❌ Broadcast information is incomplete."
      );
    }

    // Remember that the next text message is a
    // phone number for a specific broadcast recipient.
    pendingBroadcastRecipient.set(
      adminTelegramId,
      {
        step: "waiting_phone"
      }
    );

    await db.updateBroadcastStatus(
      adminTelegramId,
      "waiting_broadcast_phone"
    );

    await respond("reply", ctx, 
      "👤 *Send to Specific Person*\n\n" +
      "Please send the user's phone number.\n\n" +
      "Example:\n" +
      "`0912345678`\n\n" +
      "or\n" +
      "`+251912345678`\n\n" +
      "❌ Send /cancel to cancel.",
      {
        parse_mode: "Markdown",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "❌ Cancel",
                callback_data:
                  "broadcast_cancel_specific"
              }
            ]
          ]
        }
      }
    );
  }
);
// ============================================================
// BROADCAST CANCEL
// ============================================================

bot.callbackQuery(
  "broadcast_cancel",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(
        ctx
      );


    if (!admin) {

      return;

    }


    await answerCallback(
      ctx
    );


    await db.deleteBroadcastDraft(
      admin.telegram_id
    );


    await respond("edit", ctx, 
      "❌ Broadcast cancelled."
    );

  }
);
// ============================================================
// CONFIRM SPECIFIC RECIPIENT
// ============================================================

bot.callbackQuery(
  "broadcast_specific_confirm",
  async (ctx) => {

    const admin =
      await getCurrentAdmin(ctx);

    if (!admin) {
      return;
    }

    await answerCallback(ctx);

    const adminTelegramId =
      admin.telegram_id;

    const draft =
      await db.getBroadcastDraft(
        adminTelegramId
      );

    if (!draft) {
      return respond("edit", ctx, 
        "❌ Broadcast draft not found."
      );
    }

    if (!isBroadcastDraftComplete(draft)) {
      return respond("edit", ctx, 
        "❌ Broadcast information is incomplete."
      );
    }

    const recipient =
      pendingBroadcastRecipient.get(
        adminTelegramId
      );

    if (
      !recipient ||
      !recipient.userTelegramId
    ) {
      return respond("edit", ctx, 
        "❌ Recipient information expired. Please try again."
      );
    }

    const telegramId =
      recipient.userTelegramId;

    try {

      const userLang = normLang(await getLang(telegramId).catch(() => "en"));
      const userText = broadcastTextFor(draft, userLang);

      const replyMarkup =
        getBroadcastKeyboard(
          draft,
          telegramId,
          userLang
        );

      // ------------------------------------------------------
      // IMAGE
      // ------------------------------------------------------

      if (
        draft.include_image === true
      ) {

        await respond("photo", 
          telegramId,
          draft.image_url,
          {
            caption:
              draft.include_text === true
                ? userText
                : undefined,

            reply_markup:
              replyMarkup
          }
        );

      }

      // ------------------------------------------------------
      // TEXT ONLY
      // ------------------------------------------------------

      else if (
        draft.include_text === true
      ) {

        await respond("send", 
          telegramId,
          userText,
          {
            reply_markup:
              replyMarkup
          }
        );
      }

      pendingBroadcastRecipient.delete(
        adminTelegramId
      );

      await db.deleteBroadcastDraft(
        adminTelegramId
      );

      await respond("edit", ctx, 
        "✅ *Broadcast sent successfully.*\n\n" +
        `👤 Recipient: ${recipient.name || "Unknown"}\n` +
        `📱 Phone: \`${displayAccountNumber(recipient.phone) || "Unknown"}\``,
        {
          parse_mode: "Markdown"
        }
      );

    } catch (err) {

      console.error(
        "Specific broadcast error:",
        err
      );

      pendingBroadcastRecipient.delete(
        adminTelegramId
      );

      await respond("edit", ctx, 
        "❌ Failed to send the broadcast to this user.\n\n" +
        "The broadcast draft has NOT been deleted. " +
        "You can try again."
      );
    }
  }
);
// ============================================================
// CANCEL SPECIFIC RECIPIENT
// ============================================================

bot.callbackQuery("broadcast_cancel_specific",async (ctx) => 
  {
    const admin = await getCurrentAdmin(ctx);
    if (!admin) 
    {
      return;
    }
    await answerCallback(ctx);
    const adminTelegramId = admin.telegram_id;
    pendingBroadcastRecipient.delete(adminTelegramId);
    const draft = await db.getBroadcastDraft(adminTelegramId);
    if (draft) 
    {
      await db.updateBroadcastStatus(adminTelegramId, "preview");
    }

    await respond("edit", ctx, 
      "❌ Specific-person sending cancelled.\n\n" +
      "Your broadcast draft is still saved."
    );
  }
);
// ============================================================
// RULE MANAGER (main admin): deposit / withdrawal / transfer rules
//   Home  ->  📏 Rules  (also linked from ⚙️ Money Controls)
//   A new rule is created as an INACTIVE draft; it only starts to apply when the admin presses Activate.
//   Text answers (amounts, names) are kept in bonus_admin_sessions (flow "rule_edit"), so it works on serverless too.
// ============================================================
const RL = {
  d: { kind: "deposit",    title: "💎 Deposit rules",    one: "deposit"    },
  w: { kind: "withdrawal", title: "🏧 Withdrawal rules", one: "withdrawal" },
  t: { kind: "transfer",   title: "💸 Transfer rules",   one: "transfer"   }
};
const RL_PAGE = 6;
const RL_PERIODS = ["daily", "weekly", "monthly", "quarterly", "yearly"];

// editable fields: code -> { col, label, type, nullable }
const RL_FIELDS = {
  d: { n: { col: "name", label: "Name", short: "Name", type: "text" },
       mn: { col: "minimum_amount", label: "Minimum amount (ETB)", short: "Minimum", type: "money", nullable: true },
       mx: { col: "maximum_amount", label: "Maximum amount (ETB)", short: "Maximum", type: "money", nullable: true } },
  w: { n: { col: "name", label: "Name", short: "Name", type: "text" },
       mn: { col: "minimum_amount", label: "Minimum amount (ETB)", short: "Minimum", type: "money", nullable: true },
       mx: { col: "maximum_amount", label: "Maximum amount (ETB)", short: "Maximum", type: "money", nullable: true } },
  t: { mn: { col: "minimum_transfer_amount", label: "Minimum per transfer (ETB)", short: "Min per transfer", type: "money", zeroOk: true },
       mx: { col: "maximum_transfer_amount", label: "Maximum per transfer (ETB)", short: "Max per transfer", type: "money", nullable: true },
       ct: { col: "maximum_transfer_count", label: "Maximum number of transfers in the period", short: "Max count", type: "int", nullable: true },
       pa: { col: "maximum_period_amount", label: "Maximum total amount in the period (ETB)", short: "Max period total", type: "money", nullable: true },
       rb: { col: "minimum_remaining_balance", label: "Balance that must stay in the wallet (ETB)", short: "Keep balance", type: "money", zeroOk: true },
       pr: { col: "priority", label: "Priority (higher wins)", short: "Priority", type: "int", zeroOk: true },
       ds: { col: "description", label: "Description", short: "Note", type: "text", nullable: true } }
};

function rlMoney(n) {
  return n === null || n === undefined ? "—" : Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function rlOn(r) { return r.is_active ? "✅" : "⏸"; }
function rlScope(r) {
  if (r.account_number) return `${r.method_name || "method"} · ${displayAccountNumber(r.account_number)}`;
  if (r.payment_account_id) return `account #${r.payment_account_id}`;
  if (r.method_name) return `${r.method_name} (all accounts)`;
  return "All methods";
}
function rlLine(k, r) {
  if (k === "t") {
    return `${rlOn(r)} #${r.id} ${r.wallet_type} · ${r.period} · min ${rlMoney(r.minimum_transfer_amount)} · max ${rlMoney(r.maximum_transfer_amount)}`;
  }
  return `${rlOn(r)} #${r.id} ${htmlEsc(r.name)} · ${htmlEsc(rlScope(r))} · ${rlMoney(r.minimum_amount)} – ${rlMoney(r.maximum_amount)}`;
}
function rlDetail(k, r, note) {
  const L = [];
  if (k === "t") {
    L.push(`<b>💸 Transfer rule #${r.id}</b> ${r.is_active ? "✅ Active" : "⏸ Inactive"}`, "");
    L.push(`Wallet: <b>${r.wallet_type}</b> · Period: <b>${r.period}</b>`);
    L.push(`Minimum per transfer: <b>${rlMoney(r.minimum_transfer_amount)}</b>`);
    L.push(`Maximum per transfer: <b>${rlMoney(r.maximum_transfer_amount)}</b>`);
    L.push(`Maximum number of transfers: <b>${r.maximum_transfer_count ?? "no limit"}</b>`);
    L.push(`Maximum total in the period: <b>${rlMoney(r.maximum_period_amount)}</b>`);
    L.push(`Balance that must stay: <b>${rlMoney(r.minimum_remaining_balance)}</b>`);
    L.push(`Priority: <b>${r.priority}</b>`);
    if (r.description) L.push(`Note: ${htmlEsc(r.description)}`);
  } else {
    L.push(`<b>${RL[k].title.slice(0, 2)} ${RL[k].one[0].toUpperCase() + RL[k].one.slice(1)} rule #${r.id}</b> ${r.is_active ? "✅ Active" : "⏸ Inactive"}`, "");
    L.push(`Name: <b>${htmlEsc(r.name)}</b>`);
    L.push(`Applies to: <b>${htmlEsc(rlScope(r))}</b>`);
    L.push(`Minimum amount: <b>${rlMoney(r.minimum_amount)}</b>`);
    L.push(`Maximum amount: <b>${rlMoney(r.maximum_amount)}</b>`);
    if (r.starts_at || r.ends_at) L.push(`Dates: ${r.starts_at ? new Date(r.starts_at).toISOString().slice(0, 10) : "…"} → ${r.ends_at ? new Date(r.ends_at).toISOString().slice(0, 10) : "…"}`);
  }
  if (note) L.push("", note);
  if (!r.is_active) L.push("", "<i>Inactive: players are not affected until you press Activate.</i>");
  return L.join("\n");
}
function rlDetailKb(k, r) {
  const fields = Object.entries(RL_FIELDS[k]);
  const kb = [];
  for (let i = 0; i < fields.length; i += 2) {
    kb.push(fields.slice(i, i + 2).map(([code, f]) => ({ text: "✏️ " + (f.short || f.label), callback_data: `admin_rl_e_${k}_${r.id}_${code}` })));
  }
  if (k !== "t") kb.push([{ text: "🎯 Change what it applies to", callback_data: `admin_rl_s_${k}_${r.id}` }]);
  kb.push([
    { text: r.is_active ? "⏸ Deactivate" : "▶️ Activate", callback_data: `admin_rl_t_${k}_${r.id}` },
    { text: "🗑 Delete", callback_data: `admin_rl_x_${k}_${r.id}` }
  ]);
  kb.push([{ text: "⬅️ Back to list", callback_data: `admin_rl_l_${k}_0` }, { text: "🏠 Home", callback_data: "admin_home" }]);
  return kb;
}

async function rlShow(ctx, text, kb) {
  try {
    await respond("edit", ctx, text, { parse_mode: "HTML", reply_markup: { inline_keyboard: kb } });
  } catch (_) {
    await respond("reply", ctx, text, { parse_mode: "HTML", reply_markup: { inline_keyboard: kb } });
  }
}
async function rlSave(adminId, step, data) {
  bnHint.add(adminId);
  await db.setBonusAdminSession(adminId, "rule_edit", step, data, 15);
}
async function rlClear(adminId) {
  await db.clearBonusAdminSession(adminId);
  bnHint.delete(adminId);
}

async function rlMenu(ctx) {
  const c = await db.getRuleCounts().catch(() => ({ d: 0, w: 0, t: 0 }));
  await rlShow(ctx,
    "📏 <b>Rules</b>\n\nThe limits that apply to deposits, withdrawals and transfers. Players see the deposit limit on the deposit screen.\n\n" +
    `💎 Deposit rules: <b>${c.d}</b> active\n🏧 Withdrawal rules: <b>${c.w}</b> active\n💸 Transfer rules: <b>${c.t}</b> active`,
    [
      [{ text: "💎 Deposit rules", callback_data: "admin_rl_l_d_0" }, { text: "🏧 Withdrawal rules", callback_data: "admin_rl_l_w_0" }],
      [{ text: "💸 Transfer rules", callback_data: "admin_rl_l_t_0" }],
      [{ text: "⚙️ Money Controls", callback_data: "fr_s" }, { text: "🏠 Home", callback_data: "admin_home" }]
    ]);
}

async function rlList(ctx, k, page) {
  const rows = await db.listRules(RL[k].kind);
  const pages = Math.max(1, Math.ceil(rows.length / RL_PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = rows.slice(page * RL_PAGE, page * RL_PAGE + RL_PAGE);
  const text = `<b>${RL[k].title}</b> — ${rows.length} total` + (pages > 1 ? ` · page ${page + 1}/${pages}` : "") + "\n\n" +
    (slice.length ? slice.map((r) => rlLine(k, r)).join("\n") : "No rules yet. With no deposit/withdrawal rule there is no limit; press ➕ New rule to add one.");
  const kb = slice.map((r) => [{ text: `${rlOn(r)} #${r.id} — open`, callback_data: `admin_rl_v_${k}_${r.id}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: "◀️ Previous", callback_data: `admin_rl_l_${k}_${page - 1}` });
  if (page < pages - 1) nav.push({ text: "Next ▶️", callback_data: `admin_rl_l_${k}_${page + 1}` });
  if (nav.length) kb.push(nav);
  kb.push([{ text: "➕ New rule", callback_data: `admin_rl_n_${k}` }]);
  kb.push([{ text: "📏 Rules", callback_data: "admin_rl" }, { text: "🏠 Home", callback_data: "admin_home" }]);
  await rlShow(ctx, text, kb);
}

async function rlOpen(ctx, k, id, note) {
  const r = await db.getRule(RL[k].kind, id);
  if (!r) return rlShow(ctx, "❌ That rule no longer exists.", [[{ text: "⬅️ Back to list", callback_data: `admin_rl_l_${k}_0` }]]);
  await rlShow(ctx, rlDetail(k, r, note), rlDetailKb(k, r));
}

function rlParse(f, raw) {
  const s = String(raw || "").trim();
  if (f.type === "text") {
    if (/^(none|-)$/i.test(s) && f.nullable) return { value: null };
    if (s.length < 2 || s.length > 150) return { error: "Please send 2 to 150 characters." };
    return { value: s };
  }
  if (/^(none|no|-)$/i.test(s)) {
    if (f.nullable) return { value: null };
    if (f.zeroOk) return { value: 0 };
    return { error: "This value can not be removed. Send a number." };
  }
  const n = s.replace(/,/g, "");
  if (f.type === "int") {
    if (!/^\d{1,9}$/.test(n)) return { error: "Send a whole number, for example 5." };
    const v = Number(n);
    if (v === 0 && !f.zeroOk) return { error: "It must be greater than zero (or send none)." };
    return { value: v };
  }
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(n)) return { error: "Send an amount like 500 or 500.50." };
  const v = Number(n);
  if (v === 0 && !f.zeroOk) return { error: "It must be greater than zero (or send none)." };
  return { value: v };
}

async function rlApplyEdit(ctx, adminUserId, k, id, f, value) {
  try {
    await db.updateRule(RL[k].kind, id, { [f.col]: value });
  } catch (err) {
    const msg = db.ruleError(err);
    if (msg) return rlOpen(ctx, k, id, "❌ " + msg);
    throw err;
  }
  console.log(`[rules] admin ${adminUserId} set ${RL[k].kind}_rules#${id}.${f.col} = ${value}`);
  return rlOpen(ctx, k, id, "✅ Saved.");
}

// text hook – called from the single message:text handler
async function rlTextHook(ctx, telegramId, text) {
  const sess = await db.getBonusAdminSession(telegramId);
  if (!sess || sess.flow !== "rule_edit") return false;
  bnHint.add(sess.admin_user_id);
  if (text.startsWith("/")) {
    await rlClear(sess.admin_user_id);
    if (/^\/cancel\b/i.test(text)) { await respond("reply", ctx, "❌ Cancelled."); return true; }
    return false;
  }
  const { k, id, field } = sess.data || {};
  const f = RL_FIELDS[k] && RL_FIELDS[k][field];
  if (!f) { await rlClear(sess.admin_user_id); return false; }
  const r = rlParse(f, text);
  if (r.error) {
    await respond("reply", ctx, "❌ " + r.error + "\nTry again, or press Cancel.");
    return true;
  }
  await rlClear(sess.admin_user_id);
  await rlApplyEdit(ctx, sess.admin_user_id, k, id, f, r.value);
  return true;
}

bot.callbackQuery(/^admin_rl(?:_.*)?$/, async (ctx) => {
  try {
    await ctx.answerCallbackQuery();
    const admin = await frAdminOnly(ctx);
    if (!admin) return denyAccess(ctx);
    const p = ctx.callbackQuery.data.split("_").slice(2);    // after "admin","rl"
    const act = p[0] || "";
    const k = RL[p[1]] ? p[1] : null;
    const id = /^\d+$/.test(p[2] || "") ? Number(p[2]) : null;

    if (act === "") { await rlClear(admin.id); return await rlMenu(ctx); }
    if (act === "l" && k) { await rlClear(admin.id); return await rlList(ctx, k, Number(p[2]) || 0); }
    if (act === "v" && k && id) { await rlClear(admin.id); return await rlOpen(ctx, k, id); }

    if (act === "n" && k) {                       // new rule
      if (k === "t") {
        return await rlShow(ctx, "💸 <b>New transfer rule</b>\n\nWhich wallet is it for?", [
          [{ text: "💰 Main wallet", callback_data: "admin_rl_nw_t_main" }, { text: "🎮 Play wallet", callback_data: "admin_rl_nw_t_play" }],
          [{ text: "❌ Cancel", callback_data: "admin_rl_l_t_0" }]
        ]);
      }
      const r = await db.createRuleDraft(RL[k].kind, admin.id, { name: "New rule" });
      return await rlOpen(ctx, k, r.id, "🆕 Draft created. Set the limits, then press Activate.");
    }
    if (act === "nw" && k === "t") {              // wallet chosen -> choose period
      const w = p[2] === "play" ? "play" : "main";
      const kb = RL_PERIODS.map((x) => [{ text: x[0].toUpperCase() + x.slice(1), callback_data: `admin_rl_np_t_${w}_${x}` }]);
      kb.push([{ text: "❌ Cancel", callback_data: "admin_rl_l_t_0" }]);
      return await rlShow(ctx, `💸 <b>New transfer rule</b> (${w} wallet)\n\nFor which period?`, kb);
    }
    if (act === "np" && k === "t") {              // period chosen -> draft
      const w = p[2] === "play" ? "play" : "main";
      const period = RL_PERIODS.includes(p[3]) ? p[3] : "daily";
      const r = await db.createRuleDraft("transfer", admin.id, { wallet_type: w, period });
      return await rlOpen(ctx, "t", r.id, "🆕 Draft created. Set the limits, then press Activate.");
    }

    if (act === "t" && k && id) {                 // activate / deactivate
      const r = await db.getRule(RL[k].kind, id);
      if (!r) return await rlOpen(ctx, k, id);
      await db.updateRule(RL[k].kind, id, { is_active: !r.is_active });
      console.log(`[rules] admin ${admin.id} ${r.is_active ? "deactivated" : "activated"} ${RL[k].kind}_rules#${id}`);
      return await rlOpen(ctx, k, id, r.is_active ? "⏸ Deactivated." : "✅ Activated – it applies from now on.");
    }

    if (act === "e" && k && id) {                 // edit one field with a typed answer
      const code = p[3];
      const f = RL_FIELDS[k][code];
      if (!f) return await rlOpen(ctx, k, id);
      await rlSave(admin.id, "val", { k, id, field: code });
      const hint = f.type === "text" ? "Send the new text." : f.nullable ? "Send a number, or <b>none</b> for no limit." : f.zeroOk ? "Send a number (0 = none)." : "Send a number.";
      return await rlShow(ctx, `✏️ <b>${htmlEsc(f.label)}</b>\n\n${hint}`, [[{ text: "❌ Cancel", callback_data: `admin_rl_v_${k}_${id}` }]]);
    }

    if (act === "s" && (k === "d" || k === "w") && id) {   // scope: choose method
      const methods = await db.listPaymentMethodsForRules();
      const kb = [[{ text: "🌍 All payment methods", callback_data: `admin_rl_sm_${k}_${id}_0` }]];
      for (const m of methods) kb.push([{ text: `${m.emoji || "💳"} ${m.name}`, callback_data: `admin_rl_sm_${k}_${id}_${m.id}` }]);
      kb.push([{ text: "⬅️ Back", callback_data: `admin_rl_v_${k}_${id}` }]);
      return await rlShow(ctx, "🎯 <b>What does this rule apply to?</b>\n\nChoose a payment method:", kb);
    }
    if (act === "sm" && (k === "d" || k === "w") && id) {  // method chosen
      const mid = Number(p[3]) || 0;
      if (!mid) {
        await db.updateRule(RL[k].kind, id, { payment_method_id: null, payment_account_id: null });
        return await rlOpen(ctx, k, id, "✅ Now applies to all payment methods.");
      }
      const accounts = await db.listPaymentAccountsForRules(mid);
      const kb = [[{ text: "All accounts of this method", callback_data: `admin_rl_sa_${k}_${id}_${mid}_0` }]];
      for (const a of accounts) kb.push([{ text: `${displayAccountNumber(a.account_number)}${a.account_name ? " (" + accountOwnerFirstName(a) + ")" : ""}`, callback_data: `admin_rl_sa_${k}_${id}_${mid}_${a.id}` }]);
      kb.push([{ text: "⬅️ Back", callback_data: `admin_rl_s_${k}_${id}` }]);
      return await rlShow(ctx, "🎯 Choose the account:", kb);
    }
    if (act === "sa" && (k === "d" || k === "w") && id) {  // account chosen
      const mid = Number(p[3]) || 0;
      const aid = Number(p[4]) || 0;
      await db.updateRule(RL[k].kind, id, { payment_method_id: mid || null, payment_account_id: aid || null });
      return await rlOpen(ctx, k, id, "✅ Saved.");
    }

    if (act === "x" && k && id) {                 // delete: ask
      return await rlShow(ctx, `🗑 <b>Delete rule #${id}?</b>\n\nIf old records still use it, it is only switched off instead.`, [
        [{ text: "🗑 Yes, delete", callback_data: `admin_rl_xy_${k}_${id}` }],
        [{ text: "❌ No", callback_data: `admin_rl_v_${k}_${id}` }]
      ]);
    }
    if (act === "xy" && k && id) {
      const res = await db.deleteRule(RL[k].kind, id);
      console.log(`[rules] admin ${admin.id} ${res} ${RL[k].kind}_rules#${id}`);
      if (res === "deactivated") return await rlOpen(ctx, k, id, "🔒 Old records use this rule, so it was only deactivated.");
      return await rlList(ctx, k, 0);
    }

    return await rlMenu(ctx);
  } catch (err) {
    console.error("rule manager error:", err);
    const msg = (db.ruleError && db.ruleError(err)) || "Something went wrong.";
    try { await respond("reply", ctx, "❌ " + msg); } catch (_) {}
  }
});

// ============================================================
// ERROR HANDLER
// ============================================================
bot.catch((err) => {console.error("Telegram bot error:", err.error); });
// ============================================================
// VERCEL WEBHOOK
// ============================================================
// Telegram sends the secret you give to setWebhook(secret_token) in the header X-Telegram-Bot-Api-Secret-Token.
// With WEBHOOK_SECRET set, a request without the right header is answered 401 and never reaches the bot, so nobody
// who only knows the URL can send fake updates (for example "from" an admin).
// The variable may be written WEBHOOK_SECRET or webhook_secret on Railway (names are case-sensitive).
// TWO BOTS: this line looks like it only reads the first secret, but bot_server.js loads this file twice:
//   1st load: BOT_TOKEN = first bot's token,  WEBHOOK_SECRET = webhook_secret   -> webhook /api/bot
//   2nd load: BOT_TOKEN = BOT_TOKEN2,          WEBHOOK_SECRET = webhook_secret2  -> webhook /api/bot2
// So each bot gets its own copy of this code with its own token and its own secret (no change needed here).
// If webhook_secret2 is not set, the second bot uses webhook_secret.
const WEBHOOK_SECRET = String(process.env.WEBHOOK_SECRET || process.env.webhook_secret || "").trim();
if (!WEBHOOK_SECRET) {
  console.error("❌ WEBHOOK_SECRET is not set: anyone who knows the webhook URL can send fake Telegram updates. " +
    "Set WEBHOOK_SECRET and register the webhook with the same secret_token.");
} else if (!/^[A-Za-z0-9_-]{1,256}$/.test(WEBHOOK_SECRET)) {
  console.error("❌ WEBHOOK_SECRET may only contain A-Z, a-z, 0-9, _ and - (1-256 characters); Telegram will refuse it.");
}
module.exports = webhookCallback(bot, "http", {
  timeoutMilliseconds: 30000,
  onTimeout: "return",
  ...(WEBHOOK_SECRET ? { secretToken: WEBHOOK_SECRET } : {}),
});
