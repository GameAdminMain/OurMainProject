// Runs the Telegram bot (api/bot.js, a webhook handler written for Vercel) as a normal Railway web service.
// Start command: node bot_server.js
// Variables: BOT_TOKEN, DATABASE_URL, WEBHOOK_SECRET, PUBLIC_URL (https://<this-service>.up.railway.app), GAME_URL, optional PORT (Railway sets it)
// Second bot (optional): BOT_TOKEN2 and WEBHOOK_SECRET2. The second bot runs the same code on its own webhook path
// /api/bot2 and checks its own secret. Without WEBHOOK_SECRET2 it falls back to WEBHOOK_SECRET.
// Variable names may also be lower case (webhook_secret, webhook_secret2, bot_token2).
const http = require("http");
const https = require("https");
const fs = require("fs"), path = require("path");
const BOT_MODULE = require.resolve(fs.existsSync(path.join(__dirname, "api", "bot.js")) ? "./api/bot" : "./bot");

const env = (...names) => { for (const n of names) { const v = String(process.env[n] || "").trim(); if (v) return v; } return ""; };
const PORT = Number(process.env.PORT) || 3000;
const TOKEN = env("BOT_TOKEN");
const SECRET = env("WEBHOOK_SECRET", "webhook_secret");
const TOKEN2 = env("BOT_TOKEN2", "bot_token2");
const SECRET2 = env("WEBHOOK_SECRET2", "webhook_secret2") || SECRET;
const PUBLIC_URL = String(process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : "")).replace(/\/+$/, "");

// Loads api/bot.js with this bot's token and secret. api/bot.js reads BOT_TOKEN and WEBHOOK_SECRET when it loads,
// so they are set for the load and put back afterwards; each load gets its own grammy Bot (shared database pool).
function loadBot(token, secret) {
  const saved = { BOT_TOKEN: process.env.BOT_TOKEN, WEBHOOK_SECRET: process.env.WEBHOOK_SECRET, webhook_secret: process.env.webhook_secret };
  process.env.BOT_TOKEN = token;
  delete process.env.webhook_secret;
  if (secret) process.env.WEBHOOK_SECRET = secret; else delete process.env.WEBHOOK_SECRET;
  try {
    delete require.cache[BOT_MODULE];
    return require(BOT_MODULE);
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

// bot 1 keeps /api/bot (and "/" in case the webhook was set to the bare domain); bot 2 uses /api/bot2
const bots = [{ name: "bot 1", token: TOKEN, secret: SECRET, paths: ["/api/bot", "/"], hook: "/api/bot" }];
if (TOKEN2) {
  if (TOKEN2 === TOKEN) console.error("❌ BOT_TOKEN2 is the same as BOT_TOKEN: the second bot is not started");
  else bots.push({ name: "bot 2", token: TOKEN2, secret: SECRET2, paths: ["/api/bot2"], hook: "/api/bot2" });
}
if (!TOKEN) require(BOT_MODULE); // throws the usual "BOT_TOKEN environment variable is missing"
for (const b of bots) {
  if (!b.secret) console.error("❌ " + b.name + ": no webhook secret set");
  else if (b.name === "bot 2" && !env("WEBHOOK_SECRET2", "webhook_secret2")) console.warn("⚠️ WEBHOOK_SECRET2 is not set: bot 2 uses WEBHOOK_SECRET");
  b.handler = loadBot(b.token, b.secret);
}

const server = http.createServer((req, res) => {
  const p = req.url.split("?")[0];
  if (req.method === "POST") {
    const b = bots.find(x => x.paths.includes(p));
    if (b) return Promise.resolve(b.handler(req, res)).catch(e => { console.error(b.name + " webhook:", e); if (!res.headersSent) { res.writeHead(500); res.end(); } });
  }
  if (p === "/" || p === "/health") { res.writeHead(200, { "content-type": "text/plain" }); return res.end("ok"); }
  res.writeHead(404); res.end();
});

// register each webhook (with its own secret) every start, so it always points at this service
function setWebhook(b) {
  const body = JSON.stringify({ url: PUBLIC_URL + b.hook, ...(b.secret ? { secret_token: b.secret } : {}), allowed_updates: ["message", "callback_query", "my_chat_member", "chat_member", "pre_checkout_query", "inline_query"], drop_pending_updates: false });
  const r = https.request({ hostname: "api.telegram.org", path: "/bot" + b.token + "/setWebhook", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, resp => {
    let d = ""; resp.on("data", c => d += c); resp.on("end", () => console.log(b.name + " setWebhook (" + b.hook + "):", d.split(b.token).join("***")));
  });
  r.on("error", e => console.error(b.name + " setWebhook failed:", e.message));
  r.end(body);
}

server.listen(PORT, () => {
  console.log("🤖 Bot server on port " + PORT + " (" + bots.length + " bot(s))");
  if (!PUBLIC_URL) return console.error("❌ Set PUBLIC_URL (or generate a Railway domain): the webhook cannot be registered without it");
  bots.forEach(setWebhook);
});
process.on("unhandledRejection", e => console.error("unhandledRejection:", e));
