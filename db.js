/**
 * db.js — PostgreSQL database layer for Sisters Bingo
 * Compatible with the current public schema in beteseb-bingo.sql.
 */

const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is missing");
}

// Neon (and most hosted Postgres) needs SSL: it is on unless the database is on this machine or DB_SSL=false.
// DB_CONNECT_TIMEOUT_MS: a sleeping Neon database can need 5-20 s to wake up on the first connection.
const DB_URL = process.env.DATABASE_URL;
const DB_IS_LOCAL = /@(localhost|127\.0\.0\.1|\[::1\])[:\/]/.test(DB_URL);
const pool = new Pool({
  connectionString: DB_URL,
  ssl:
    process.env.DB_SSL === "false" || DB_IS_LOCAL
      ? false
      : { rejectUnauthorized: false },
  max: Number(process.env.DB_POOL_MAX || 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS || 30000),
  keepAlive: true,
});

pool.on("error", (err) => {
  // an idle connection dropped by the network / Neon: the pool discards it and opens a new one on demand
  console.error("PostgreSQL pool: idle connection lost (" + (err && err.code ? err.code : "error") + "): " + (err && err.message));
});

function normalizeEthiopianPhone(phone) {
  if (phone == null) return null;

  let digits = String(phone).replace(/\D/g, "");

  if (!digits) return null;

  if (
    /^09\d{8}$/.test(digits) ||
    /^07\d{8}$/.test(digits)
  ) {
    digits = "251" + digits.slice(1);
  } else if (/^[97]\d{8}$/.test(digits)) {
    digits = "251" + digits;
  }

  return /^251[97]\d{8}$/.test(digits)
    ? digits
    : null;
}

// any country: Ethiopian numbers keep the 251… form; other numbers are kept as the full
// international number in digits (country code first, 8-15 digits, the way Telegram sends them)
function normalizeAnyPhone(phone) {
  const et = normalizeEthiopianPhone(phone);
  if (et) return et;
  if (phone == null) return null;

  let s = String(phone).trim().replace(/[^\d+]/g, "");
  if (s.startsWith("+")) s = s.slice(1);
  else if (s.startsWith("00")) s = s.slice(2);
  s = s.replace(/\D/g, "");

  return /^[1-9]\d{7,14}$/.test(s) ? s : null;
}

// WHERE condition that finds a user by phone number.
// Ethiopian numbers match on the last 9 digits (09…, 251… and +251… are the same person), but only
// against Ethiopian-style stored numbers; numbers from other countries must match the full number,
// so a foreign number never matches an Ethiopian account that happens to end in the same 9 digits.
// Returns { sql, value } or null when the input is not a phone number.
function phoneMatch(column, phone, paramNo = 1) {
  const d = `REGEXP_REPLACE(${column}, '[^0-9]', '', 'g')`;
  const et = normalizeEthiopianPhone(phone);
  if (et) {
    return { sql: `(RIGHT(${d}, 9) = $${paramNo} AND (LENGTH(${d}) <= 10 OR ${d} LIKE '251%'))`, value: et.slice(-9) };
  }
  const intl = normalizeAnyPhone(phone);
  if (intl) return { sql: `${d} = $${paramNo}`, value: intl };
  return null;
}

function last9(phone) {
  if (phone == null) return null;

  const digits = String(phone).replace(/\D/g, "");

  return digits.length >= 9
    ? digits.slice(-9)
    : null;
}

function toPositiveInteger(value, field) {
  const n = Number(value);

  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`Invalid ${field}`);
  }

  return n;
}

function toPositiveAmount(value, field = "amount") {
  const n = Number(value);

  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ${field}`);
  }

  return n;
}

function amountFromReceipt(receipt) {
  const raw = receipt?.settledAmount;

  if (raw === null || raw === undefined) {
    throw new Error("Deposit amount is missing");
  }

  const cleaned =
    String(raw).replace(/[^0-9.]/g, "");

  const amount = Number(cleaned);

  if (
    !Number.isFinite(amount) ||
    amount <= 0
  ) {
    throw new Error("Invalid deposit amount amount = " + amount);
  }

  return amount;
}

async function safeRollback(client) {
  try {
    await client.query("ROLLBACK");
  } catch (err) {
    console.error(
      "Rollback error:",
      err
    );
  }
}


// ------------------------------------------------------------
// Admin money restrictions (see financial_restrictions.sql)
// The database raises  FEATURE_DISABLED:<feature>:<system|user>  when an action is blocked.
// ------------------------------------------------------------
// languages a player can choose (codes stored in users.language); English is the default
const USER_LANGUAGES = require("./i18n").LANGS;

const FINANCIAL_FEATURES = ["deposit", "withdraw", "transfer_main", "transfer_play"];

function parseFeatureDisabled(err) {
  const m = /FEATURE_DISABLED:(deposit|withdraw|transfer_main|transfer_play):(system|user)/.exec(
    String((err && err.message) || "")
  );
  return m ? { feature: m[1], scope: m[2] } : null;
}

// run inside an open transaction, after the user row is locked
async function assertFinancialAllowed(client, userId, feature) {
  await client.query("SELECT public.assert_financial_allowed($1::integer, $2::varchar)", [userId, feature]);
}

// shared paging for the money-history screens: clamps the page, returns { rows, total, page, pages }
async function historyPage(countSql, rowsSql, params, page, pageSize) {
  const size = Math.max(1, Math.min(50, Number(pageSize) || 10));
  const total = Number((await pool.query(countSql, params)).rows[0]?.n || 0);
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(1, Math.floor(Number(page) || 1)), pages);
  const rows = total
    ? (await pool.query(rowsSql, [...params, size, (p - 1) * size])).rows
    : [];
  return { rows, total, page: p, pages, pageSize: size };
}

// admin receipt lookup (ref_lookup.js): one deposit with the player, payment method / account, who approved or rejected it,
// the deposit rule and the ledger transaction. The callers add the WHERE / ORDER BY.
const RECEIPT_DEPOSIT_SQL = `
  SELECT d.id, d.reference, d.amount, d.status, d.depositor_name, d.depositor_account,
         d.created_at, d.approved_at, d.rejected_at, d.rejection_reason, d.updated_at,
         d.transaction_id, d.rule_id, d.approved_by_id, d.rejected_by_id,
         u.id AS user_id, u.telegram_id, u.name AS user_name, u.phone AS user_phone,
         u.is_blocked AS user_blocked, u.is_active AS user_active,
         pm.name AS pm_name, pm.amharic_name AS pm_amharic_name, pm.emoji AS pm_emoji,
         pa.account_name AS pa_name, pa.account_number AS pa_number,
         ap.name AS approved_by_name, ap.telegram_id AS approved_by_tg,
         rj.name AS rejected_by_name, rj.telegram_id AS rejected_by_tg,
         dr.name AS rule_name, dr.code AS rule_code,
         ft.status AS tx_status
  FROM deposits d
  LEFT JOIN users u ON u.id = d.user_id
  LEFT JOIN payment_methods pm ON pm.id = d.deposit_method_id
  LEFT JOIN payment_accounts pa ON pa.id = d.payment_account_id
  LEFT JOIN users ap ON ap.id = d.approved_by_id
  LEFT JOIN users rj ON rj.id = d.rejected_by_id
  LEFT JOIN deposit_rules dr ON dr.id = d.rule_id
  LEFT JOIN financial_transactions ft ON ft.id = d.transaction_id
`;

// reconciliation checks (reconcile.js decides severity and title): countSql returns n, sampleSql the rows to show.
// PROVIDER_DEPOSIT_MISSING and PROVIDER_WITHDRAWAL_MISSING take $1 / $2 = the period the provider statement covers.
const RECON_WALLET_BASE = `
    FROM wallets w
    LEFT JOIN wallet_balances b ON b.wallet_id = w.id
    LEFT JOIN (SELECT wallet_id, SUM(amount) s FROM ledger_entries GROUP BY 1) l ON l.wallet_id = w.id
    WHERE COALESCE(b.balance,0) <> COALESCE(l.s,0)`;
const RECON_WD_BASE = `
    FROM withdrawals w
    LEFT JOIN (SELECT transaction_id, SUM(amount) s FROM ledger_entries GROUP BY 1) o ON o.transaction_id = w.transaction_id
    LEFT JOIN (SELECT ft.reversed_transaction_id rid, SUM(le.amount) s FROM financial_transactions ft JOIN ledger_entries le ON le.transaction_id = ft.id
               WHERE ft.type = 'refund' AND ft.reversed_transaction_id IS NOT NULL GROUP BY 1) r ON r.rid = w.transaction_id
    WHERE (w.status IN ('pending','processing','approved') AND (w.transaction_id IS NULL OR ABS(COALESCE(o.s,0) + w.amount) > 0.005 OR COALESCE(r.s,0) <> 0))
       OR (w.status IN ('rejected','cancelled','failed') AND w.transaction_id IS NOT NULL AND ABS(COALESCE(o.s,0) + COALESCE(r.s,0)) > 0.005)`;
const RECON_GAME_BASE = `
    FROM bingo_games g
    LEFT JOIN (SELECT game_id, SUM(payout) p FROM bingo_winners GROUP BY 1) bw ON bw.game_id = g.id
    LEFT JOIN (SELECT t.source_id, SUM(le.amount) w FROM financial_transactions t JOIN ledger_entries le ON le.transaction_id = t.id
               WHERE t.type IN ('win','adjustment') AND t.source_type = 'bingo_game' GROUP BY 1) wl ON wl.source_id = g.id::text
    WHERE g.status = 'completed' AND (ABS(COALESCE(bw.p,0) - COALESCE(wl.w,0)) > 0.005 OR COALESCE(bw.p,0) > g.prize_pool + 0.005)`;
const RECON_CHECKS = {
  WALLET_MISMATCH: {
    countSql: `SELECT COUNT(*) n ${RECON_WALLET_BASE}`,
    sampleSql: `SELECT w.id wallet_id, w.user_id, w.wallet_type, COALESCE(b.balance,0) balance, COALESCE(l.s,0) ledger, COALESCE(b.balance,0)-COALESCE(l.s,0) diff ${RECON_WALLET_BASE} ORDER BY ABS(COALESCE(b.balance,0)-COALESCE(l.s,0)) DESC`,
  },
  NEGATIVE_BALANCE: {
    countSql: `SELECT COUNT(*) n FROM wallet_balances WHERE balance < 0`,
    sampleSql: `SELECT wallet_id, balance FROM wallet_balances WHERE balance < 0`,
  },
  DEPOSIT_LEDGER: {
    countSql: `SELECT COUNT(*) n FROM deposits d
               LEFT JOIN financial_transactions t ON t.id = d.transaction_id
               LEFT JOIN (SELECT transaction_id, SUM(amount) s FROM ledger_entries GROUP BY 1) l ON l.transaction_id = d.transaction_id
               WHERE d.status = 'completed' AND (t.id IS NULL OR t.type <> 'deposit' OR ABS(COALESCE(l.s,0) - COALESCE(d.amount,0)) > 0.005)`,
    sampleSql: `SELECT d.id, d.user_id, d.reference, d.amount, t.type tx_type, COALESCE(l.s,0) ledger FROM deposits d
               LEFT JOIN financial_transactions t ON t.id = d.transaction_id
               LEFT JOIN (SELECT transaction_id, SUM(amount) s FROM ledger_entries GROUP BY 1) l ON l.transaction_id = d.transaction_id
               WHERE d.status = 'completed' AND (t.id IS NULL OR t.type <> 'deposit' OR ABS(COALESCE(l.s,0) - COALESCE(d.amount,0)) > 0.005) ORDER BY d.id DESC`,
  },
  DEPOSIT_OLD: {
    countSql: `SELECT COUNT(*) n FROM deposits WHERE status IN ('pending','processing') AND created_at < now() - interval '2 hours'`,
    sampleSql: `SELECT id, user_id, amount, reference, status, created_at FROM deposits WHERE status IN ('pending','processing') AND created_at < now() - interval '2 hours' ORDER BY created_at`,
  },
  WITHDRAWAL_LEDGER: {
    countSql: `SELECT COUNT(*) n ${RECON_WD_BASE}`,
    sampleSql: `SELECT w.id, w.user_id, w.status, w.amount, COALESCE(o.s,0) reserved, COALESCE(r.s,0) refunded ${RECON_WD_BASE} ORDER BY w.id DESC`,
  },
  WITHDRAWAL_STALE: {
    countSql: `SELECT COUNT(*) n FROM withdrawals WHERE (status = 'pending' AND created_at < now() - interval '6 hours') OR (status = 'processing' AND COALESCE(claimed_at, created_at) < now() - interval '30 minutes')`,
    sampleSql: `SELECT id, user_id, amount, status, needs_review, created_at FROM withdrawals WHERE (status = 'pending' AND created_at < now() - interval '6 hours') OR (status = 'processing' AND COALESCE(claimed_at, created_at) < now() - interval '30 minutes') ORDER BY created_at`,
  },
  GAME_PAYOUT: {
    countSql: `SELECT COUNT(*) n ${RECON_GAME_BASE}`,
    sampleSql: `SELECT g.id, g.game_code, g.prize_pool, COALESCE(bw.p,0) winners_payout, COALESCE(wl.w,0) ledger_wins ${RECON_GAME_BASE} ORDER BY g.id DESC`,
  },
  GAME_STUCK: {
    countSql: `SELECT COUNT(*) n FROM bingo_games WHERE status IN ('waiting','selection','playing') AND created_at < now() - interval '20 minutes'`,
    sampleSql: `SELECT id, game_code, status, stake_amount, card_count, created_at FROM bingo_games WHERE status IN ('waiting','selection','playing') AND created_at < now() - interval '20 minutes' ORDER BY created_at`,
  },
  PROVIDER_DEPOSIT_MISSING: {
    countSql: `SELECT COUNT(*) n FROM deposits d WHERE d.status = 'completed' AND d.created_at BETWEEN $1 AND $2
               AND NOT EXISTS (SELECT 1 FROM provider_statement_lines p WHERE p.direction = 'in' AND p.reference = d.reference AND ABS(p.amount - d.amount) < 0.005)`,
    sampleSql: `SELECT d.id, d.user_id, d.reference, d.amount, d.created_at FROM deposits d WHERE d.status = 'completed' AND d.created_at BETWEEN $1 AND $2
               AND NOT EXISTS (SELECT 1 FROM provider_statement_lines p WHERE p.direction = 'in' AND p.reference = d.reference AND ABS(p.amount - d.amount) < 0.005) ORDER BY d.created_at DESC`,
  },
  PROVIDER_DEPOSIT_UNCREDITED: {
    countSql: `SELECT COUNT(*) n FROM provider_statement_lines p WHERE p.direction = 'in'
               AND NOT EXISTS (SELECT 1 FROM deposits d WHERE d.status = 'completed' AND d.reference = p.reference AND ABS(p.amount - d.amount) < 0.005)`,
    sampleSql: `SELECT p.provider, p.reference, p.amount, p.counterparty, p.occurred_at FROM provider_statement_lines p WHERE p.direction = 'in'
               AND NOT EXISTS (SELECT 1 FROM deposits d WHERE d.status = 'completed' AND d.reference = p.reference AND ABS(p.amount - d.amount) < 0.005) ORDER BY p.occurred_at DESC`,
  },
  PROVIDER_WITHDRAWAL_MISSING: {
    countSql: `SELECT COUNT(*) n FROM withdrawals w WHERE w.status = 'approved' AND COALESCE(w.processed_at, w.updated_at) BETWEEN $1 AND $2
               AND NOT EXISTS (SELECT 1 FROM provider_statement_lines p WHERE p.direction = 'out' AND ABS(p.amount - w.amount) < 0.005
                   AND regexp_replace(COALESCE(p.counterparty,''),'\\D','','g') = regexp_replace(COALESCE(w.account_number,''),'\\D','','g')
                   AND p.occurred_at BETWEEN COALESCE(w.processed_at, w.updated_at) - interval '2 days' AND COALESCE(w.processed_at, w.updated_at) + interval '2 days')`,
    sampleSql: `SELECT w.id, w.user_id, w.amount, w.account_number, COALESCE(w.processed_at, w.updated_at) paid_at FROM withdrawals w WHERE w.status = 'approved' AND COALESCE(w.processed_at, w.updated_at) BETWEEN $1 AND $2
               AND NOT EXISTS (SELECT 1 FROM provider_statement_lines p WHERE p.direction = 'out' AND ABS(p.amount - w.amount) < 0.005
                   AND regexp_replace(COALESCE(p.counterparty,''),'\\D','','g') = regexp_replace(COALESCE(w.account_number,''),'\\D','','g')
                   AND p.occurred_at BETWEEN COALESCE(w.processed_at, w.updated_at) - interval '2 days' AND COALESCE(w.processed_at, w.updated_at) + interval '2 days') ORDER BY w.id DESC`,
  },
  PROVIDER_PAYMENT_UNKNOWN: {
    countSql: `SELECT COUNT(*) n FROM provider_statement_lines p WHERE p.direction = 'out'
               AND NOT EXISTS (SELECT 1 FROM withdrawals w WHERE w.status = 'approved' AND ABS(p.amount - w.amount) < 0.005
                   AND regexp_replace(COALESCE(p.counterparty,''),'\\D','','g') = regexp_replace(COALESCE(w.account_number,''),'\\D','','g')
                   AND p.occurred_at BETWEEN COALESCE(w.processed_at, w.updated_at) - interval '2 days' AND COALESCE(w.processed_at, w.updated_at) + interval '2 days')`,
    sampleSql: `SELECT p.provider, p.reference, p.amount, p.counterparty, p.occurred_at FROM provider_statement_lines p WHERE p.direction = 'out'
               AND NOT EXISTS (SELECT 1 FROM withdrawals w WHERE w.status = 'approved' AND ABS(p.amount - w.amount) < 0.005
                   AND regexp_replace(COALESCE(p.counterparty,''),'\\D','','g') = regexp_replace(COALESCE(w.account_number,''),'\\D','','g')
                   AND p.occurred_at BETWEEN COALESCE(w.processed_at, w.updated_at) - interval '2 days' AND COALESCE(w.processed_at, w.updated_at) + interval '2 days') ORDER BY p.occurred_at DESC`,
  },
};

// one manual deposit request for the admin card; used_deposit_* is filled when the reference is already in deposits
const MANUAL_DEPOSIT_CLAIM_MINUTES = 5;   // same lease as a claimed withdrawal
const MANUAL_DEPOSIT_SQL = `
  SELECT r.*, u.telegram_id, u.name AS user_name, u.phone AS user_phone,
         pm.name AS pm_name, pm.amharic_name AS pm_amharic_name, pm.emoji AS pm_emoji,
         h.name AS handled_by_name,
         ud.id AS used_deposit_id, ud.status AS used_deposit_status
    FROM manual_deposit_requests r
    JOIN users u ON u.id = r.user_id
    LEFT JOIN payment_methods pm ON pm.id = r.payment_method_id
    LEFT JOIN users h ON h.id = r.handled_by_id
    LEFT JOIN LATERAL (SELECT d.id, d.status FROM deposits d WHERE UPPER(d.reference) = UPPER(r.reference) LIMIT 1) ud ON TRUE`;

// ------------------------------------------------------------
// users.telegram_username: the player's Telegram @username (without the @), NULL when they have none.
// The column is added on first use (same idea as ensureApprovalSchema), so the bot keeps working
// even if telegram_username_migration.sql was not run yet.
// ------------------------------------------------------------
let usernameColumnReady = null;

function ensureUsernameColumn() {
  if (!usernameColumnReady) {
    usernameColumnReady = pool
      .query(`ALTER TABLE public.users ADD COLUMN IF NOT EXISTS telegram_username varchar(64)`)
      .catch(err => {
        usernameColumnReady = null;   // try again on the next call
        throw err;
      });
  }
  return usernameColumnReady;
}

// Telegram usernames are 5–32 letters, digits or _ ; anything else (or none) is stored as NULL
function cleanTelegramUsername(username) {
  const u = String(username || "").trim().replace(/^@/, "");
  return /^[A-Za-z0-9_]{1,64}$/.test(u) ? u : null;
}

// ------------------------------------------------------------
// Approval modes (admin bot: Pending -> Approval modes)
// payment_approval_modes and the 'deposit' admin role are added on first use, so the bot needs no manual SQL step.
// ------------------------------------------------------------
const APPROVAL_MODES = ["auto", "manual"];
const APPROVAL_MODE_DEFAULTS = { deposit: "auto", withdraw: "manual" };   // = how the bot worked before the switch existed
let approvalSchemaReady = null;

function ensureApprovalSchema() {
  if (!approvalSchemaReady) {
    approvalSchemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS public.payment_approval_modes (
          feature    varchar(20) PRIMARY KEY CHECK (feature IN ('deposit', 'withdraw')),
          mode       varchar(10) NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'manual')),
          updated_by integer,
          updated_at timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO public.payment_approval_modes (feature, mode)
          VALUES ('deposit', 'auto'), ('withdraw', 'manual')
          ON CONFLICT (feature) DO NOTHING;
        CREATE TABLE IF NOT EXISTS public.manual_deposit_requests (
          id                   serial PRIMARY KEY,
          user_id              integer NOT NULL REFERENCES public.users(id),
          payment_method_id    integer,
          payment_account_id   integer,
          reference            varchar(100) NOT NULL,
          message              text,
          shown_account_name   varchar(100),
          shown_account_number varchar(100),
          amount               numeric(18,2),
          status               varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
          deposit_id           integer,
          handled_by_id        integer,
          handled_at           timestamptz,
          rejection_reason     varchar(150),
          created_at           timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS manual_deposit_requests_status_idx ON public.manual_deposit_requests (status, created_at);
        ALTER TABLE public.manual_deposit_requests ADD COLUMN IF NOT EXISTS claimed_by_id integer;
        ALTER TABLE public.manual_deposit_requests ADD COLUMN IF NOT EXISTS claimed_at timestamptz;
        -- the amount the PLAYER says they sent (saved when the request is made; amount = what the admin approved)
        ALTER TABLE public.manual_deposit_requests ADD COLUMN IF NOT EXISTS requested_amount numeric(18,2);
      `);
      // allow admin_role = 'deposit'. Kept separate: if the database user may not change the users table, the modes
      // still work and only giving someone the Deposit Admin role fails (the error is in the log).
      try {
        await pool.query(`
          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint
               WHERE conname = 'users_admin_role_check'
                 AND conrelid = 'public.users'::regclass
                 AND pg_get_constraintdef(oid) LIKE '%deposit%'
            ) THEN
              ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_admin_role_check;
              ALTER TABLE public.users ADD CONSTRAINT users_admin_role_check CHECK (
                admin_role IS NULL OR admin_role IN ('main', 'statistics', 'withdrawal', 'broadcast', 'deposit')
              );
            END IF;
          END $$;
        `);
      } catch (err) {
        console.error("ensureApprovalSchema: could not add the 'deposit' admin role:", err.message);
      }
    })().catch((err) => {
      approvalSchemaReady = null;   // try again on the next call
      console.error("ensureApprovalSchema error:", err);
      throw err;
    });
  }
  return approvalSchemaReady;
}

// Steps 9-15 of a deposit: credit the Play wallet, check the ledger, raise the payment account balance, mark the
// deposit completed and award deposit bonuses. Runs inside the caller's open transaction with the user row locked.
// approveDeposit() calls it for automatic deposits (adminId null = the bot), approveManualDeposit() when a deposit
// admin approves a deposit that waited in Pending.
async function creditPendingDepositTx(client, { userId, telegramId, deposit, paymentAccountId, amount, receiptNo, adminId = null }) {
        const user = { id: userId };
        const paymentAccount = { id: paymentAccountId };
        const parsedTelegramId = Number(telegramId);
        const awardedBonuses = [];

        // ------------------------------------------------------------
        // 9. Credit ONLY the Play wallet
        //
        // users.balance is intentionally NOT updated.
        // ------------------------------------------------------------

        const transactionResult = await client.query(
            `
            SELECT credit_deposit_to_wallet(
                $1,
                $2,
                $3,
                $4,
                NULL,
                $5
            ) AS transaction_id
            `,
            [
                user.id,
                amount,
                deposit.id,
                `deposit:credit:${deposit.id}`,
                `Deposit ${receiptNo}`
            ]
        );

        if (transactionResult.rowCount !== 1) {
            throw new Error(
                "Failed to create deposit financial transaction."
            );
        }

        const transactionId =
            transactionResult.rows[0].transaction_id;

        if (!transactionId) {
            throw new Error(
                "Deposit financial transaction was not created."
            );
        }

        // ------------------------------------------------------------
        // 10. Verify the financial transaction
        // ------------------------------------------------------------

        const transactionCheck = await client.query(
            `
            SELECT
                id,
                user_id,
                type,
                status,
                source_type,
                source_id
            FROM financial_transactions
            WHERE id = $1
            FOR UPDATE
            `,
            [transactionId]
        );

        if (transactionCheck.rowCount !== 1) {
            throw new Error(
                "Deposit financial transaction could not be verified."
            );
        }

        const transaction =
            transactionCheck.rows[0];

        if (Number(transaction.user_id) !== Number(user.id)) {
            throw new Error(
                "Deposit transaction user mismatch."
            );
        }

        if (transaction.type !== "deposit") {
            throw new Error(
                "Invalid financial transaction type for deposit."
            );
        }

        if (transaction.status !== "completed") {
            throw new Error(
                "Deposit financial transaction is not completed."
            );
        }

        if (transaction.source_type !== "deposit") {
            throw new Error(
                "Deposit transaction source mismatch."
            );
        }

        if (String(transaction.source_id) !== String(deposit.id)) {
            throw new Error(
                "Deposit transaction source ID mismatch."
            );
        }

        // ------------------------------------------------------------
        // 11. Verify the ledger entry belongs to the PLAY wallet
        // ------------------------------------------------------------

        const ledgerResult = await client.query(
            `
            SELECT
                le.id,
                le.wallet_id,
                le.amount,
                w.wallet_type
            FROM ledger_entries le
            JOIN wallets w
                ON w.id = le.wallet_id
            WHERE le.transaction_id = $1
            FOR UPDATE
            `,
            [transactionId]
        );

        if (ledgerResult.rowCount !== 1) {
            throw new Error(
                "Deposit must create exactly one wallet ledger entry."
            );
        }

        const ledger = ledgerResult.rows[0];

        if (ledger.wallet_type !== "play") {
            throw new Error(
                "Deposit attempted to credit a non-play wallet."
            );
        }

        if (Number(ledger.amount) !== Number(amount)) {
            throw new Error(
                "Deposit ledger amount does not match the receipt amount."
            );
        }

        // ------------------------------------------------------------
        // 12. Increase the payment account balance
        //
        // This is separate from the user's wallet.
        // Both operations remain inside the same DB transaction.
        // ------------------------------------------------------------

        const paymentAccountUpdate = await client.query(
            `
            UPDATE payment_accounts
            SET
                balance = balance + $1
            WHERE id = $2
              AND is_active = TRUE
              AND is_removed = FALSE
            RETURNING
                id,
                balance
            `,
            [
                amount,
                paymentAccount.id
            ]
        );

        if (paymentAccountUpdate.rowCount !== 1) {
            throw new Error(
                "Payment account could not be updated."
            );
        }

        const updatedPaymentAccount =
            paymentAccountUpdate.rows[0];

        // ------------------------------------------------------------
        // 13. Mark deposit completed
        // ------------------------------------------------------------

        const completedDepositResult = await client.query(
            `
            UPDATE deposits
            SET
                transaction_id = $1,
                status = 'completed',
                approved_by_id = $3,
                approved_at = NOW(),
                updated_at = NOW()
            WHERE id = $2
              AND status = 'pending'
            RETURNING
                id,
                status,
                transaction_id,
                rule_id,
                approved_at,
                updated_at
            `,
            [
                transactionId,
                deposit.id,
                adminId
            ]
        );

        if (completedDepositResult.rowCount !== 1) {
            throw new Error(
                "Deposit could not be marked as completed."
            );
        }

		// ------------------------------------------------------------
		// 14. Evaluate and award eligible deposit bonuses
		//
		// IMPORTANT:
		// This happens inside the SAME database transaction as the
		// deposit. If any bonus award fails, the entire deposit is
		// rolled back.
		// ------------------------------------------------------------
		
		const eligibleBonusesResult = await client.query(
		    `
		    SELECT
		        campaign_id,
		        campaign_code,
		        campaign_name,
		        bonus_type,
		        game_system_id,
		        amount,
		        percentage,
		        multiplier,
		        wagering_multiplier,
		        min_deposit_amount,
		        max_bonus_amount,
		        validity_hours,
		        stackable,
		        stack_group,
		        priority
		    FROM public.get_eligible_deposit_bonus_campaigns(
		        $1::integer,
		        $2::integer,
		        $3::numeric
		    )
		    ORDER BY
		        priority DESC,
		        campaign_id ASC
		    `,
		    [
		        user.id,
		        deposit.id,
		        amount
		    ]
		);
		
		for (const campaign of eligibleBonusesResult.rows) {
		
		    const idempotencyKey =
		        `deposit-bonus:${deposit.id}:${campaign.campaign_id}`;
		
		    const bonusResult = await client.query(
		        `
		        SELECT
		            bonus_id,
		            transaction_id
		        FROM public.award_bonus(
		            $1,
		            $2,
		            $3,
		            $4,
		            $5,
		            $6,
		            $7,
		            $8::jsonb
		        )
		        `,
		        [
		            user.id,
		            campaign.campaign_id,
		            amount,
		            "deposit",
		            String(deposit.id),
		            idempotencyKey,
		            `Deposit bonus: ${campaign.campaign_name}`,
		            JSON.stringify({
		                deposit_id: deposit.id,
		                deposit_reference: deposit.reference,
		                deposit_amount: amount,
		                campaign_id: campaign.campaign_id,
		                campaign_code: campaign.campaign_code,
		                campaign_name: campaign.campaign_name,
		                bonus_type: campaign.bonus_type,
		                stackable: campaign.stackable,
		                stack_group: campaign.stack_group,
		                priority: campaign.priority
		            })
		        ]
		    );
		
		    if (bonusResult.rowCount !== 1) {
		        throw new Error(
		            `Failed to award bonus campaign ${campaign.campaign_id}.`
		        );
		    }
		
		    const awardedBonus = bonusResult.rows[0];
		
		    awardedBonuses.push({
		        campaignId: Number(campaign.campaign_id),
		        campaignCode: campaign.campaign_code,
		        campaignName: campaign.campaign_name,
		        bonusType: campaign.bonus_type,
		        bonusId: Number(awardedBonus.bonus_id),
		        transactionId: Number(awardedBonus.transaction_id)
		    });
		}

        // ------------------------------------------------------------
		// 15. Read final wallet balances
		// ------------------------------------------------------------

        const balancesResult = await client.query(
            `
            SELECT
                user_id,
                telegram_id,
                name,
                main_wallet_id,
                main_balance,
                play_wallet_id,
                play_balance,
                total_balance
            FROM user_wallet_balances
            WHERE telegram_id = $1
            `,
            [parsedTelegramId]
        );

        if (balancesResult.rowCount !== 1) {
            throw new Error(
                "Could not verify final wallet balances."
            );
        }

        const balances = balancesResult.rows[0];

        return { transactionId, transaction, updatedPaymentAccount, completedDepositResult, awardedBonuses, balances };
}

// ------------------------------------------------------------
// Admin alerts on/off (admin bot: Money Controls -> deposit / withdrawal alerts, Statistics -> new user alerts)
// One row per alert in admin_notification_settings (admin_notifications.sql). The table is also created on first use,
// so the bot keeps working if the SQL file was not run yet. A missing row = OFF.
// ------------------------------------------------------------
const ADMIN_ALERT_KEYS = ["deposit", "withdrawal", "new_user"];
// who gets each alert: main admins + the admins of this role
const ADMIN_ALERT_ROLES = { deposit: "deposit", withdrawal: "withdrawal", new_user: "statistics" };
let adminAlertSchemaReady = null;
function ensureAdminAlertSchema() {
  if (!adminAlertSchemaReady) {
    adminAlertSchemaReady = pool
      .query(
        `CREATE TABLE IF NOT EXISTS public.admin_notification_settings (
           key         text PRIMARY KEY CHECK (key IN ('deposit', 'withdrawal', 'new_user')),
           enabled     boolean NOT NULL DEFAULT false,
           updated_by  bigint,
           updated_at  timestamptz NOT NULL DEFAULT now()
         )`
      )
      .catch(err => {
        adminAlertSchemaReady = null;   // try again on the next call
        throw err;
      });
  }
  return adminAlertSchemaReady;
}

// one game for the admin screens: by its code (what players see) or its number; a JS number = the id only
async function adminFindGame(input) {
    const byIdOnly = typeof input === "number";   // the 🔄 Refresh button passes the game's id
    const raw = String(input ?? "").trim().replace(/^#/, "");
    if (!raw || raw.length > 40) return null;
    const asId = /^\d{1,12}$/.test(raw) ? Number(raw) : null;
    const { rows: g } = await pool.query(
      `SELECT g.id, g.game_code, g.status, g.stake_id, g.stake_amount, g.commission_rate, g.gross_pot, g.commission_amount,
              g.prize_pool, g.card_count, g.max_cards_per_player, g.is_split,
              COALESCE(array_length(g.called_numbers, 1), 0)::int AS called_count, g.called_numbers,
              -- end_bingo_game() stores called_numbers SORTED; the real call order is the fairness order (read this way
              -- so it works where fairness.sql was never run)
              to_jsonb(g) -> 'fairness_order' AS fairness_order,
              g.selection_started_at, g.started_at, g.ended_at, g.created_at,
              r.name AS room_name, s.name AS stake_name,
              EXTRACT(EPOCH FROM (now() - COALESCE(g.started_at, g.selection_started_at, g.created_at)))::int AS age_seconds
         FROM bingo_games g
         LEFT JOIN bingo_rooms r ON r.id = g.room_id
         LEFT JOIN bingo_stakes s ON s.id = g.stake_id
        WHERE (NOT $3::boolean AND UPPER(g.game_code) = UPPER($1)) OR ($2::bigint IS NOT NULL AND g.id = $2::bigint)
        ORDER BY (UPPER(g.game_code) = UPPER($1)) DESC
        LIMIT 1`,
      [raw, asId, byIdOnly]
    );
    if (!g.length) return null;
    return g[0];
}

// users.last_seen writes are throttled (telegramId -> ms of the last write)
const lastSeenTouched = new Map();
const LAST_SEEN_TOUCH_MS = 60 * 1000;

module.exports = {

  async saveClientError(e) {
    const cut = (v, n) => String(v == null ? "" : v).slice(0, n);
    await pool.query(
      `INSERT INTO public.client_errors (kind, message, src, line, telegram_id, screen, lang, version, ua, stack)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [cut(e.kind, 12), cut(e.message, 300), cut(e.src, 120), Number(e.line) || 0, cut(e.telegramId, 20), cut(e.screen, 24), cut(e.lang, 4), cut(e.version, 20), cut(e.ua, 160), cut(e.stack, 800)]
    );
    await pool.query("DELETE FROM public.client_errors WHERE at < now() - interval '14 days' AND random() < 0.02");
  },

  FINANCIAL_FEATURES,
  parseFeatureDisabled,


async getBingoUserDashboard(userId) {
  const id = toPositiveInteger(
    userId,
    "userId"
  );

  const { rows } = await pool.query(
    `
      SELECT public.get_bingo_user_dashboard(
        $1::integer
      ) AS result
    `,
    [id]
  );

  const result = rows[0]?.result;

  if (!result) {
    throw new Error(
      "Failed to retrieve Bingo user dashboard."
    );
  }

  return result;
},

	/**
 * Get transfer limits and current usage for a user's wallet.
 *
 * @param {number} userId
 * @param {"main"|"play"} walletType
 * @returns {Promise<object>}
 */
async getTransferLimits(userId, walletType) {
    if (!userId) {
        throw new Error("User ID is required");
    }

    if (!["main", "play"].includes(walletType)) {
        throw new Error("Invalid wallet type");
    }

    const { rows } = await pool.query(
        `
        SELECT public.get_transfer_limits($1, $2) AS limits
        `,
        [
            userId,
            walletType
        ]
    );

    if (!rows.length || !rows[0].limits) {
        throw new Error("Unable to load transfer limits");
    }

    return rows[0].limits;
},

async getTransferRecipient(phone) {
  const { rows } = await pool.query(
    `
    SELECT *
    FROM find_transfer_recipient($1)
    LIMIT 1
    `,
    [phone]
  );

  return rows[0] || null;
},

async transferWallet(
  senderUserId,
  receiverPhone,
  walletType,
  amount,
  idempotencyKey,
  description = "Telegram wallet transfer"
) {
  let rows;
  try {
    ({ rows } = await pool.query(
      `
      SELECT public.transfer_wallet(
        $1::integer,
        $2::varchar,
        $3::varchar,
        $4::numeric,
        $5::varchar,
        $6::text
      ) AS result
      `,
      [
        senderUserId,
        receiverPhone,
        walletType,
        amount,
        idempotencyKey,
        description
      ]
    ));
  } catch (err) {
    const blockedFeature = parseFeatureDisabled(err);
    if (blockedFeature) err.featureDisabled = blockedFeature;
    throw err;
  }

  return rows[0]?.result || null;
},	
	
async getActiveStakes() {
    const { rows } = await pool.query(`
        SELECT
            bs.id AS stake_id,
            bs.name AS stake_name,
            bs.amount,
            bs.is_active,
            bs.display_order,
            bs.display_name,
            bs.show_room_page,

            br.id AS room_id,
            br.name AS room_name,
            br.code AS room_code,
            br.status AS room_status,
            br.min_players,
            br.max_players,
            br.card_count,
            br.max_cards_per_player,
            br.selection_seconds,
            br.next_round_seconds,
            cr.commission_rate

        FROM bingo_stakes bs

        INNER JOIN bingo_room_stakes brs
            ON brs.stake_id = bs.id
            AND brs.status = 'active'

        INNER JOIN bingo_rooms br
            ON br.id = brs.room_id
            AND br.status = 'active'

        LEFT JOIN bingo_commission_rules cr
            ON cr.id = br.commission_rule_id

        WHERE bs.is_active = true

        ORDER BY
            bs.display_order ASC,
            bs.amount ASC,
            br.id ASC
    `);

    return rows.map(row => ({
        id: String(row.stake_id).toLowerCase(),

        dbId: row.stake_id,
        name: row.stake_name,
        displayName: row.display_name,
        amount: Number(row.amount),

        showRoomPage: row.show_room_page === true,
        isActive: row.is_active,
        displayOrder: Number(row.display_order),

        roomId: Number(row.room_id),
        roomName: row.room_name,
        roomCode: row.room_code,

        minPlayers: Number(row.min_players),

        maxPlayers:
            row.max_players === null
                ? null
                : Number(row.max_players),

        cardCount: Number(row.card_count),
        maxCardsPerPlayer: Number(row.max_cards_per_player),
        selectionSeconds: Number(row.selection_seconds),
        nextRoundSeconds: Number(row.next_round_seconds),
        // commission of the room's rule (percent); null when the rule is missing
        commissionRate: row.commission_rate === null || row.commission_rate === undefined ? null : Number(row.commission_rate)
    }));
},

  // ============================================================
  // USER LOOKUPS / REGISTRATION
  // ============================================================

  async getUserByTelegramId(telegramId) {

    const { rows } =
      await pool.query(
        `
        SELECT
          id,
          telegram_id,
          name,
          phone,      
          is_admin,
          admin_role,
          is_active,
          is_blocked,
          created_at,
          last_seen
        FROM users
        WHERE telegram_id = $1
          AND is_active = TRUE
        LIMIT 1
        `,
        [telegramId]
      );

    return rows[0] || null;
  },



  async getAdminFinancialStatistics() {
  const { rows } = await pool.query(`
    WITH deposit_stats AS (
      SELECT
        d.payment_account_id,
        COUNT(*) AS deposit_count,
        COALESCE(SUM(d.amount), 0) AS deposit_amount
      FROM deposits d
      GROUP BY d.payment_account_id
    ),

    withdrawal_stats AS (
      SELECT
        w.payment_account_id,
        COUNT(*) AS withdrawal_count,
        COALESCE(SUM(w.amount), 0) AS withdrawal_amount
      FROM withdrawals w
      WHERE w.status = 'approved'
        AND w.payment_account_id IS NOT NULL
      GROUP BY w.payment_account_id
    ),

    account_stats AS (
      SELECT
        pa.id AS payment_account_id,
        pa.account_name,
        pa.account_number,
        pa.balance,

        pm.id AS payment_method_id,
        pm.name AS payment_method_name,
        pm.amharic_name AS payment_method_amharic,
        pm.emoji AS payment_method_emoji,

        COALESCE(ds.deposit_count, 0) AS deposit_count,
        COALESCE(ds.deposit_amount, 0) AS deposit_amount,

        COALESCE(ws.withdrawal_count, 0) AS withdrawal_count,
        COALESCE(ws.withdrawal_amount, 0) AS withdrawal_amount

      FROM payment_accounts pa

      JOIN payment_methods pm
        ON pm.id = pa.payment_method_id

      LEFT JOIN deposit_stats ds
        ON ds.payment_account_id = pa.id

      LEFT JOIN withdrawal_stats ws
        ON ws.payment_account_id = pa.id

      WHERE pa.is_removed = FALSE
    )

    SELECT
      payment_account_id,
      account_name,
      account_number,
      balance,

      payment_method_id,
      payment_method_name,
      payment_method_amharic,
      payment_method_emoji,

      deposit_count,
      deposit_amount,

      withdrawal_count,
      withdrawal_amount

    FROM account_stats

    ORDER BY
      payment_method_id ASC,
      payment_account_id ASC
  `);

  const accounts = rows.map((row) => ({
    paymentAccountId:
      Number(row.payment_account_id),

    accountName:
      row.account_name || "Unnamed Account",

    accountNumber:
      row.account_number || "",

    balance:
      Number(row.balance || 0),

    paymentMethodId:
      Number(row.payment_method_id),

    paymentMethodName:
      row.payment_method_name || "Payment Method",

    paymentMethodAmharic:
      row.payment_method_amharic || "",

    paymentMethodEmoji:
      row.payment_method_emoji || "💳",

    depositCount:
      Number(row.deposit_count || 0),

    depositAmount:
      Number(row.deposit_amount || 0),

    withdrawalCount:
      Number(row.withdrawal_count || 0),

    withdrawalAmount:
      Number(row.withdrawal_amount || 0)
  }));

  const totalDepositCount =
    accounts.reduce(
      (sum, account) =>
        sum + account.depositCount,
      0
    );

  const totalDepositAmount =
    accounts.reduce(
      (sum, account) =>
        sum + account.depositAmount,
      0
    );

  const totalWithdrawalCount =
    accounts.reduce(
      (sum, account) =>
        sum + account.withdrawalCount,
      0
    );

  const totalWithdrawalAmount =
    accounts.reduce(
      (sum, account) =>
        sum + account.withdrawalAmount,
      0
    );

  return {
    accounts,

    totalDepositCount,
    totalDepositAmount,

    totalWithdrawalCount,
    totalWithdrawalAmount
  };
},

  async getUserByTelegramIdIncludingInactive(
    telegramId
  ) {

    const { rows } =
      await pool.query(
        `
        SELECT
          id,
          telegram_id,
          name,
          phone,
          is_admin,
          admin_role,
          is_active,
          is_blocked,
          created_at,
          last_seen
        FROM users
        WHERE telegram_id = $1
        LIMIT 1
        `,
        [telegramId]
      );

    return rows[0] || null;
  },

  async getUserByPhone(phone) {

    const match =
      phoneMatch("phone", phone);

    if (!match) {
      return null;
    }

    const { rows } =
      await pool.query(
        `
        SELECT
          id,
          telegram_id,
          name,
          phone,          
          is_active,
          is_admin,
          is_blocked,
          admin_role
        FROM users
        WHERE ${match.sql}
          AND is_active = TRUE          
          AND is_blocked = FALSE
        LIMIT 1
        `,
        [match.value]
      );

    return rows[0] || null;
  },

  async getUserByPhoneForAdmin(phone) {

    const match =
      phoneMatch("phone", phone);

    if (!match) {
      return null;
    }

    const { rows } =
      await pool.query(
        `
        SELECT
          id,
          telegram_id,
          name,
          phone,
          is_active,
          is_blocked,
          is_admin,
          admin_role,
          created_at,
          to_jsonb(users) ->> 'telegram_username' AS telegram_username   -- works before the column exists too
        FROM users
        WHERE ${match.sql}
          AND is_active = TRUE
        LIMIT 1
        `,
        [match.value]
      );

    return rows[0] || null;
  },

  // ============================================================
  // ADMIN > MANAGE USER: money summary and paged money history of ONE user (by users.id)
  // ============================================================

  // counts, totals, bonus received and the current wallets, in ONE query
  async getAdminUserMoneySummary(userId) {
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `
      SELECT
        (SELECT COUNT(*) FROM manual_deposit_requests r WHERE r.user_id = u.id AND r.status = 'pending') AS deposit_pending,
        (SELECT COUNT(*) FROM manual_deposit_requests r WHERE r.user_id = u.id AND r.status = 'rejected') AS deposit_rejected,
        (SELECT COUNT(*) FROM deposits d WHERE d.user_id = u.id AND d.status = 'completed') AS deposit_count,
        (SELECT COALESCE(SUM(d.amount), 0) FROM deposits d WHERE d.user_id = u.id AND d.status = 'completed') AS deposit_total,
        (SELECT COUNT(*) FROM withdrawals w WHERE w.user_id = u.id AND w.status = 'approved') AS withdraw_count,
        (SELECT COALESCE(SUM(w.amount), 0) FROM withdrawals w WHERE w.user_id = u.id AND w.status = 'approved') AS withdraw_total,
        (SELECT COUNT(*) FROM withdrawals w WHERE w.user_id = u.id AND w.status IN ('pending', 'processing')) AS withdraw_pending,
        (SELECT COALESCE(SUM(b.awarded_amount), 0) FROM user_bonuses b
           WHERE b.user_id = u.id AND b.status IN ('active', 'completed', 'expired', 'forfeited')) AS bonus_total,
        (SELECT COUNT(*) FROM user_bonuses b WHERE b.user_id = u.id) AS bonus_count,
        (SELECT COUNT(*) FROM user_bonuses b
           WHERE b.user_id = u.id AND b.status IN ('active', 'completed', 'expired', 'forfeited')) AS bonus_received_count,
        COALESCE(wb.main_balance, 0) AS main_balance,
        COALESCE(wb.play_balance, 0) AS play_balance,
        COALESCE(wb.bonus_balance, 0) AS bonus_balance
      FROM users u
      LEFT JOIN user_wallet_balances wb ON wb.user_id = u.id
      WHERE u.id = $1
      LIMIT 1
      `,
      [userId]
    );
    if (!rows.length) return null;
    const r = rows[0], n = v => Number(v || 0);
    return {
      depositCount: n(r.deposit_count), depositTotal: n(r.deposit_total),
      depositPending: n(r.deposit_pending), depositRejected: n(r.deposit_rejected),
      withdrawCount: n(r.withdraw_count), withdrawTotal: n(r.withdraw_total), withdrawPending: n(r.withdraw_pending),
      bonusTotal: n(r.bonus_total), bonusCount: n(r.bonus_count), bonusReceivedCount: n(r.bonus_received_count),
      mainBalance: n(r.main_balance), playBalance: n(r.play_balance), bonusBalance: n(r.bonus_balance)
    };
  },

  // games played by ONE user, broken down by stake amount (completed games only; refunded/cancelled seats not counted)
  async getAdminUserGamesByStake(userId) {
    const { rows } = await pool.query(
      `
      SELECT g.stake_amount,
             COUNT(*)::int                                AS games,
             COUNT(*) FILTER (WHERE bp.amount_won > 0)::int AS wins
      FROM bingo_participants bp
      JOIN bingo_games g ON g.id = bp.game_id AND g.status = 'completed'
      WHERE bp.user_id = $1
        AND bp.status NOT IN ('refunded', 'cancelled')
      GROUP BY g.stake_amount
      ORDER BY g.stake_amount
      `,
      [userId]
    );
    return rows.map(r => ({ stake: Number(r.stake_amount), games: Number(r.games), wins: Number(r.wins) }));
  },

  // every game ONE user joined, newest first (admin Manage User > Games), with a summary over all of them.
  // result: won (completed game, amount_won > 0) | lost (completed, nothing won) | refunded (seat or game cancelled) | playing
  async getAdminUserGames(userId, page = 1, pageSize = 10) {
    const h = await historyPage(
      `SELECT COUNT(*) AS n FROM bingo_participants bp WHERE bp.user_id = $1`,
      `
      SELECT bp.id, g.game_code, g.stake_amount, bp.amount_paid, bp.amount_won,
             (SELECT COUNT(*)::int FROM bingo_participant_cards pc WHERE pc.participant_id = bp.id) AS cards,
             CASE
               WHEN bp.status IN ('refunded', 'cancelled') OR g.status = 'cancelled' THEN 'refunded'
               WHEN g.status = 'completed' AND bp.amount_won > 0 THEN 'won'
               WHEN g.status = 'completed' THEN 'lost'
               ELSE 'playing'
             END AS result,
             to_char(COALESCE(g.started_at, bp.joined_at) AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI') AS when_text
      FROM bingo_participants bp
      JOIN bingo_games g ON g.id = bp.game_id
      WHERE bp.user_id = $1
      ORDER BY COALESCE(g.started_at, bp.joined_at) DESC, bp.id DESC
      LIMIT $2 OFFSET $3
      `,
      [userId], page, pageSize
    );
    const { rows } = await pool.query(
      `
      SELECT COUNT(*) FILTER (WHERE g.status = 'completed' AND bp.status NOT IN ('refunded', 'cancelled'))::int AS played,
             COUNT(*) FILTER (WHERE g.status = 'completed' AND bp.status NOT IN ('refunded', 'cancelled') AND bp.amount_won > 0)::int AS wins,
             COALESCE(SUM(bp.amount_paid) FILTER (WHERE g.status = 'completed' AND bp.status NOT IN ('refunded', 'cancelled')), 0) AS staked,
             COALESCE(SUM(bp.amount_won)  FILTER (WHERE g.status = 'completed' AND bp.status NOT IN ('refunded', 'cancelled')), 0) AS won
      FROM bingo_participants bp
      JOIN bingo_games g ON g.id = bp.game_id
      WHERE bp.user_id = $1
      `,
      [userId]
    );
    const r = rows[0] || {};
    h.summary = { played: Number(r.played || 0), wins: Number(r.wins || 0), staked: Number(r.staked || 0), won: Number(r.won || 0) };
    return h;
  },

  // ---------- admin Statistics -> 🎮 Game details: one game by its code (what players see, e.g. in refund messages) or its number ----------
  // Returns null when no game matches. Players: everyone in the game with cartelas, paid, won and refund state
  // (refunds = financial_transactions type 'refund' that reverse the cartela's stake, written by cancel_bingo_game()).
  async getAdminGameDetails(input) {
    const game = await adminFindGame(input);
    if (!game) return null;

    const { rows: players } = await pool.query(
      `WITH cards AS (
         SELECT pc.participant_id, pc.id AS pc_id, pc.card_id, pc.is_disqualified,
                ft.id AS refund_tx_id, ft.created_at AS refunded_at, ft.metadata ->> 'reason' AS refund_reason
           FROM bingo_participant_cards pc
           LEFT JOIN LATERAL (
             SELECT f.id, f.created_at, f.metadata FROM financial_transactions f
              WHERE f.reversed_transaction_id = pc.transaction_id AND f.type = 'refund'
              ORDER BY f.id LIMIT 1
           ) ft ON TRUE
          WHERE pc.game_id = $1
       )
       SELECT bp.id AS participant_id, bp.user_id, u.name, u.phone, u.telegram_id::text AS telegram_id,
              (u.telegram_id BETWEEN 1 AND 300) AS is_test,
              bp.amount_paid, bp.amount_won, bp.status, bp.is_disqualified,
              COUNT(c.pc_id)::int AS cards,
              COALESCE(ARRAY_AGG(c.card_id ORDER BY c.card_id) FILTER (WHERE c.pc_id IS NOT NULL), '{}') AS card_ids,
              COUNT(c.refund_tx_id)::int AS refunded_cards,
              COALESCE((SELECT SUM(le.amount) FROM ledger_entries le
                          JOIN wallets w ON w.id = le.wallet_id AND w.user_id = bp.user_id
                         WHERE le.transaction_id IN (SELECT c2.refund_tx_id FROM cards c2
                                                      WHERE c2.participant_id = bp.id AND c2.refund_tx_id IS NOT NULL)), 0) AS refunded_amount,
              MAX(c.refunded_at) AS refunded_at,
              MAX(c.refund_reason) AS refund_reason
         FROM bingo_participants bp
         JOIN users u ON u.id = bp.user_id
         LEFT JOIN cards c ON c.participant_id = bp.id
        WHERE bp.game_id = $1
        GROUP BY bp.id, u.id
        ORDER BY (bp.amount_won > 0) DESC, (u.telegram_id BETWEEN 1 AND 300), bp.joined_at, bp.id`,
      [game.id]
    );

    const { rows: winners } = await pool.query(
      `SELECT w.user_id, u.name, w.card_id, w.payout, w.created_at
         FROM bingo_winners w JOIN users u ON u.id = w.user_id
        WHERE w.game_id = $1 ORDER BY w.id`,
      [game.id]
    );
    return { game, players, winners };
  },

  // ---------- admin Statistics -> 🏆 Winner cartela: every winning cartela of a game with its 25 numbers and owner ----------
  async getAdminGameWinnerCards(input) {
    const game = await adminFindGame(input);
    if (!game) return null;
    const { rows: winners } = await pool.query(
      `SELECT w.id, w.card_id, w.payout, w.created_at, w.user_id,
              u.name, u.phone, u.telegram_id::text AS telegram_id,
              to_jsonb(u) ->> 'telegram_username' AS telegram_username,
              (SELECT pc.card_data FROM bingo_participant_cards pc
                WHERE pc.participant_id = w.participant_id AND pc.card_id = w.card_id
                ORDER BY pc.id LIMIT 1) AS card_data
         FROM bingo_winners w
         JOIN users u ON u.id = w.user_id
        WHERE w.game_id = $1
        ORDER BY w.id`,
      [game.id]
    );
    return { game, winners };
  },

  // when ONE user was last online: the newest of users.last_seen (bot / game app), the last game joined and the last
  // deposit / withdrawal request. The activity tables cover the time before last_seen was kept up to date.
  async getAdminUserLastActivity(userId) {
    const { rows } = await pool.query(
      `
      SELECT u.last_seen,
             (SELECT MAX(bp.joined_at) FROM bingo_participants bp WHERE bp.user_id = u.id) AS last_game,
             GREATEST(
               (SELECT MAX(d.created_at) FROM deposits d WHERE d.user_id = u.id),
               (SELECT MAX(r.created_at) FROM manual_deposit_requests r WHERE r.user_id = u.id),
               (SELECT MAX(w.created_at) FROM withdrawals w WHERE w.user_id = u.id)
             ) AS last_money
      FROM users u
      WHERE u.id = $1
      `,
      [userId]
    );
    if (!rows.length) return null;
    const r = rows[0];
    const last = [r.last_seen, r.last_game, r.last_money].filter(Boolean)
      .reduce((a, b) => (new Date(b) > new Date(a) ? b : a), null);
    return { lastSeen: r.last_seen, lastGame: r.last_game, lastMoney: r.last_money, last };
  },

  // the user's newest completed deposit, newest approved withdrawal and newest bonus received
  // (same statuses the money summary counts). Each is null when the user has none.
  async getAdminUserLastMoney(userId) {
    const { rows } = await pool.query(
      `
      SELECT
        (SELECT json_build_object('amount', d.amount, 'at', d.created_at)
           FROM deposits d
           WHERE d.user_id = $1 AND d.status = 'completed'
           ORDER BY d.created_at DESC, d.id DESC
           LIMIT 1) AS last_deposit,
        (SELECT json_build_object('amount', w.amount, 'at', w.created_at, 'method', pm.name)
           FROM withdrawals w
           LEFT JOIN payment_methods pm ON pm.id = w.payment_method_id
           WHERE w.user_id = $1 AND w.status = 'approved'
           ORDER BY w.created_at DESC, w.id DESC
           LIMIT 1) AS last_withdrawal,
        (SELECT json_build_object('amount', b.awarded_amount, 'at', COALESCE(b.awarded_at, b.created_at))
           FROM user_bonuses b
           WHERE b.user_id = $1 AND b.status IN ('active', 'completed', 'expired', 'forfeited')
           ORDER BY COALESCE(b.awarded_at, b.created_at) DESC, b.id DESC
           LIMIT 1) AS last_bonus
      `,
      [userId]
    );
    const r = rows[0] || {};
    const fix = x => (x ? { ...x, amount: x.amount == null ? null : Number(x.amount) } : null);
    return { lastDeposit: fix(r.last_deposit), lastWithdrawal: fix(r.last_withdrawal), lastBonus: fix(r.last_bonus) };
  },

  // marks a user as online now (bot message / button, game app login). At most one write per user per minute.
  // player changed their name (Statistics > tap name). name is already checked by bot.js (checkPlayerName).
  async updateUserName(telegramId, name) {
    const { rows } = await pool.query(
      `UPDATE users SET name = $2, updated_at = NOW()
       WHERE telegram_id = $1
       RETURNING id, telegram_id, name`,
      [telegramId, String(name).slice(0, 50)]
    );
    return rows[0] || null;
  },

  // username: pass ctx.from.username from the bot to keep users.telegram_username up to date
  // (NULL if the player removed it); leave it out (undefined) where it is not known, e.g. the game app.
  async touchUserLastSeen(telegramId, username) {
    const key = String(telegramId), now = Date.now();
    if (now - (lastSeenTouched.get(key) || 0) < LAST_SEEN_TOUCH_MS) return;
    lastSeenTouched.set(key, now);
    if (lastSeenTouched.size > 50000) lastSeenTouched.clear();
    if (username !== undefined) {
      await ensureUsernameColumn();
      await pool.query(
        `UPDATE users SET telegram_username = $2
         WHERE telegram_id = $1 AND telegram_username IS DISTINCT FROM $2`,
        [telegramId, cleanTelegramUsername(username)]
      );
    }
    await pool.query(
      `UPDATE users SET last_seen = NOW()
       WHERE telegram_id = $1 AND (last_seen IS NULL OR last_seen < NOW() - INTERVAL '1 minute')`,
      [telegramId]
    );
  },

  // deposits: payment method, reference number, the account the money was sent TO, amount, status, date
  // includes manual deposit requests that are waiting or were rejected (approved ones are already in deposits)
  async getAdminUserDeposits(userId, page = 1, pageSize = 5) {
    await ensureApprovalSchema();
    return historyPage(
      `SELECT (SELECT COUNT(*) FROM deposits d WHERE d.user_id = $1)
            + (SELECT COUNT(*) FROM manual_deposit_requests r WHERE r.user_id = $1 AND r.status IN ('pending', 'rejected')) AS n`,
      `
      SELECT * FROM (
        SELECT d.id, d.amount, d.reference, d.status, d.rejection_reason,
               d.depositor_account, d.depositor_name,
               pa.account_number AS deposit_account,
               d.created_at,
               to_char(d.created_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI') AS when_text,
               pm.name AS method_name, FALSE AS is_manual_request
        FROM deposits d
        LEFT JOIN payment_accounts pa ON pa.id = d.payment_account_id
        LEFT JOIN payment_methods pm ON pm.id = COALESCE(pa.payment_method_id, d.deposit_method_id)
        WHERE d.user_id = $1
        UNION ALL
        SELECT r.id, r.amount, r.reference, r.status, r.rejection_reason,
               NULL, NULL,
               r.shown_account_number,
               r.created_at,
               to_char(r.created_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI'),
               pm.name, TRUE
        FROM manual_deposit_requests r
        LEFT JOIN payment_methods pm ON pm.id = r.payment_method_id
        WHERE r.user_id = $1 AND r.status IN ('pending', 'rejected')
      ) x
      ORDER BY x.created_at DESC, x.id DESC
      LIMIT $2 OFFSET $3
      `,
      [userId], page, pageSize
    );
  },

  // withdrawals: payment method, the account the money was sent TO, amount, status, date
  async getAdminUserWithdrawals(userId, page = 1, pageSize = 5) {
    return historyPage(
      `SELECT COUNT(*) AS n FROM withdrawals w WHERE w.user_id = $1`,
      `
      SELECT w.id, w.amount, w.account_number, w.status,
             to_char(w.created_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI') AS when_text,
             pm.name AS method_name
      FROM withdrawals w
      LEFT JOIN payment_methods pm ON pm.id = w.payment_method_id
      WHERE w.user_id = $1
      ORDER BY w.created_at DESC, w.id DESC
      LIMIT $2 OFFSET $3
      `,
      [userId], page, pageSize
    );
  },

  // one user by users.id, same columns as getUserByPhoneForAdmin (used when an admin screen is re-opened)
  async getUserByIdForAdmin(userId) {
    const { rows } = await pool.query(
      `SELECT id, telegram_id, name, phone, is_active, is_blocked, is_admin, admin_role, created_at,
              to_jsonb(users) ->> 'telegram_username' AS telegram_username
       FROM users WHERE id = $1 AND is_active = TRUE LIMIT 1`,
      [userId]
    );
    return rows[0] || null;
  },

async registerUser(telegramId, name, phone, telegramUsername = null) {
  // phone numbers from any country are accepted (Ethiopian ones are stored as 251…)
  const normalizedPhone = normalizeAnyPhone(phone);
  const match = phoneMatch("phone", normalizedPhone);

  if (!normalizedPhone || !match) {
    throw new Error("Invalid phone number");
  }

  // Telegram @username (without @), NULL when the player has none
  const username = cleanTelegramUsername(telegramUsername);
  await ensureUsernameColumn();

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const telegramResult = await client.query(
      `
      SELECT *
      FROM users
      WHERE telegram_id = $1
      LIMIT 1
      FOR UPDATE
      `,
      [telegramId]
    );

    if (telegramResult.rows.length) {
      await client.query("ROLLBACK");

      return {
        status: "existing_telegram",
        user: telegramResult.rows[0]
      };
    }

    const phoneResult = await client.query(
      `
      SELECT *
      FROM users
      WHERE ${match.sql}
      LIMIT 1
      FOR UPDATE
      `,
      [match.value]
    );

    if (phoneResult.rows.length) {
      const existingUser = phoneResult.rows[0];

      // If the existing account is blocked/banned
      if (existingUser.is_blocked) {
        await client.query("ROLLBACK");

        return {
          status: "banned",
          user: existingUser
        };
      }

      const updated = await client.query(
        `
        UPDATE users
        SET
          telegram_id = $1,
          name = $2,
          phone = $3,
          telegram_username = $5,
          is_active = TRUE,
          last_seen = NOW()
        WHERE id = $4
        RETURNING *
        `,
        [
          telegramId,
          name,
          normalizedPhone,
          existingUser.id,
          username
        ]
      );

      await client.query("COMMIT");

      return {
        status: "reconnected",
        user: updated.rows[0]
      };
    }

    const inserted = await client.query(
      `
      INSERT INTO users (
        telegram_id,
        name,
        phone,
        is_active,
        is_admin,
        is_blocked,
        last_seen,
        language,
        telegram_username
      )
      VALUES (
        $1,
        $2,
        $3,
        TRUE,
        FALSE,
        FALSE,
        NOW(),
        'en',
        $4
      )
      RETURNING *
      `,
      [
        telegramId,
        name,
        normalizedPhone,
        username
      ]
    );

    await client.query("COMMIT");

    return {
      status: "new",
      user: inserted.rows[0]
    };

  } catch (err) {
    await safeRollback(client);

    if (err.code === "23505") {
      return {
        status: "already_exists",
        user: null
      };
    }

    throw err;

  } finally {
    client.release();
  }
},


  async reconnectUserByPhone(
    telegramId,
    name,
    phone
  ) {

    const match =
      phoneMatch("phone", phone);

    if (!match) {
      return {
        status: "not_found"
      };
    }

    const client =
      await pool.connect();

    try {

      await client.query(
        "BEGIN"
      );

      const { rows } =
        await client.query(
          `
          SELECT *
          FROM users
          WHERE ${match.sql}
          LIMIT 1
          FOR UPDATE
          `,
          [match.value]
        );

      if (!rows.length) {

        await client.query(
          "ROLLBACK"
        );

        return {
          status: "not_found"
        };
      }

      const user =
        rows[0];

      if (
        String(user.telegram_id) ===
        String(telegramId)
      ) {

        await client.query(
          "ROLLBACK"
        );

        return {
          status: "same_account",
          user
        };
      }

      /*
       * SECURITY:
       * Do not allow an active account to be
       * taken over simply by knowing its phone.
       */
      if (user.is_active) {

        await client.query(
          "ROLLBACK"
        );

        return {
          status: "account_active",
          user
        };
      }

      const existingTelegram =
        await client.query(
          `
          SELECT id
          FROM users
          WHERE telegram_id = $1
          LIMIT 1
          `,
          [telegramId]
        );

      if (
        existingTelegram.rows.length
      ) {

        await client.query(
          "ROLLBACK"
        );

        return {
          status:
            "telegram_already_used"
        };
      }

      const updated =
        await client.query(
          `
          UPDATE users
          SET
            telegram_id = $1,
            name = $2,
            is_active = TRUE,
            last_seen = NOW()
          WHERE id = $3
          RETURNING *
          `,
          [
            telegramId,
            name,
            user.id
          ]
        );

      await client.query(
        "COMMIT"
      );

      return {
        status: "reconnected",
        user: updated.rows[0]
      };

    } catch (err) {

      await safeRollback(
        client
      );

      throw err;

    } finally {

      client.release();

    }
  },

  async reactivateUserByTelegramId(
    telegramId
  ) {

    const { rows } =
      await pool.query(
        `
        UPDATE users
        SET
          is_active = TRUE,
          last_seen = NOW()
        WHERE telegram_id = $1          
        RETURNING *
        `,
        [telegramId]
      );

    return rows[0] || null;
  },

  async deactivateUser(
    telegramId
  ) {

    const { rows } =
      await pool.query(
        `
        UPDATE users
        SET is_active = FALSE
        WHERE telegram_id = $1
          AND is_admin = FALSE
        RETURNING *
        `,
        [telegramId]
      );

    return rows[0] || null;
  },

  // ============================================================
  // ADMIN / USER MANAGEMENT
  // ============================================================

  async getAdminByTelegramId(
    telegramId
  ) {

    const { rows } =
      await pool.query(
        `
        SELECT
          id,
          telegram_id,
          name,
          phone,
          is_admin,
          admin_role,
          is_active,
          is_blocked
        FROM users
        WHERE telegram_id = $1
          AND is_admin = TRUE
          AND is_active = TRUE
          AND is_blocked = FALSE
        LIMIT 1
        `,
        [telegramId]
      );

    return rows[0] || null;
  },

  async isAdmin(
    telegramId
  ) {

    const admin =
      await this.getAdminByTelegramId(
        telegramId
      );

    return !!admin;
  },

  async getAllAdmins() {

    const { rows } =
      await pool.query(
        `
        SELECT
          id,
          telegram_id,
          name,
          phone,
          is_admin,
          admin_role,
          is_active,
          is_blocked
        FROM users
        WHERE is_admin = TRUE
          AND is_active = TRUE          
          AND is_blocked = FALSE
        ORDER BY id
        `
      );

    return rows;
  },

  async setUserAdminRole(
    userId,
    role
  ) {

    const validRoles = [
      "main",
      "statistics",
      "withdrawal",
      "broadcast",
      "deposit"
    ];

    if (
      !validRoles.includes(role)
    ) {
      throw new Error(
        "Invalid admin role"
      );
    }

    // the 'deposit' role needs the widened users_admin_role_check
    if (role === "deposit") {
      await ensureApprovalSchema();
    }

    const { rows } =
      await pool.query(
        `
        UPDATE users
        SET
          is_admin = TRUE,
          admin_role = $1
        WHERE id = $2
          AND is_active = TRUE
          AND is_blocked = FALSE
        RETURNING
          id,
          telegram_id,
          name,
          phone,
          is_admin,
          admin_role,
          is_active,
          is_blocked
        `,
        [
          role,
          userId
        ]
      );

    return rows[0] || null;
  },

  async removeUserAdminRole(
    userId
  ) {

    const { rows } =
      await pool.query(
        `
        UPDATE users
        SET
          is_admin = FALSE,
          admin_role = NULL
        WHERE id = $1
        RETURNING
          id,
          telegram_id,
          name,
          phone,
          is_admin,
          admin_role,
          is_active,
          is_blocked
        `,
        [userId]
      );

    return rows[0] || null;
  },

  // ============================================================
  // GAME BONUS (game_bonus.sql): "play N games in a window, get a % of the cash stakes as Bonus"
  // ============================================================

  // evaluate one finished game; returns {awards:[...], errors:[...]} or {skipped:'...'}
  async processGameBonuses(gameId) {
    const { rows } = await pool.query(
      "SELECT public.process_game_bonuses($1::bigint) AS result",
      [gameId]
    );
    return rows[0]?.result || null;
  },

  // catch-up for finished games that were missed (idempotent)
  async processPendingGameBonuses(limit = 50) {
    const { rows } = await pool.query(
      "SELECT public.process_pending_game_bonuses($1::integer) AS result",
      [limit]
    );
    return rows[0]?.result || null;
  },

  // progress of one player (users.id) in every running game-bonus campaign
  async getGameBonusProgress(userId) {
    const { rows } = await pool.query(
      "SELECT public.get_game_bonus_progress($1::integer) AS progress",
      [userId]
    );
    return rows[0]?.progress || [];
  },

  // ============================================================
  // MONEY RESTRICTIONS (main admin only; checked again inside the database)
  // ============================================================

  // userId = users.id, or null for the system-wide switches only
  async getFinancialStatus(userId = null) {
    const { rows } = await pool.query(
      "SELECT public.get_financial_status($1::integer) AS status",
      [userId]
    );
    return rows[0]?.status || null;
  },

  // feature: deposit | withdraw | transfer_main | transfer_play | transfer (both) | all
  async setUserFinancialRestriction(adminUserId, targetUserId, feature, blocked, reason = null) {
    const { rows } = await pool.query(
      "SELECT public.set_user_financial_restriction($1::integer,$2::integer,$3::varchar,$4::boolean,$5::text) AS result",
      [adminUserId, targetUserId, feature, Boolean(blocked), reason]
    );
    return rows[0]?.result || null;
  },

  async setSystemFinancialFlag(adminUserId, feature, enabled, reason = null) {
    const { rows } = await pool.query(
      "SELECT public.set_system_financial_flag($1::integer,$2::varchar,$3::boolean,$4::text) AS result",
      [adminUserId, feature, Boolean(enabled), reason]
    );
    return rows[0]?.result || null;
  },

  // ---------- player language (user_language.sql + user_language_more.sql) ----------
  // returns one of USER_LANGUAGES; English is the default (not chosen, unknown, or the column is not installed yet)
  async getUserLanguage(telegramId) {
    try {
      const { rows } = await pool.query("SELECT language FROM users WHERE telegram_id = $1", [telegramId]);
      const l = rows[0]?.language;
      return USER_LANGUAGES.includes(l) ? l : "en";
    } catch (_) {
      return "en";
    }
  },

  async setUserLanguage(telegramId, lang) {
    if (!USER_LANGUAGES.includes(lang)) return false;
    const { rowCount } = await pool.query("UPDATE users SET language = $2 WHERE telegram_id = $1", [telegramId, lang]);
    return rowCount > 0;
  },

  // ---------- admin: top depositors / withdrawers ----------
  // days = null -> all time. Deposits: status 'completed'. Withdrawals: status 'approved'.
  async getTopDepositors(days = null, limit = 10) {
    const d = days ? Math.max(1, Math.min(3650, Number(days) || 0)) || null : null;
    const { rows } = await pool.query(
      `
      SELECT u.id, u.name, u.phone, u.telegram_id,
             SUM(x.amount)::numeric(18,2) AS total,
             COUNT(*)::int AS n,
             to_char(MAX(x.created_at) AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI') AS last_at
      FROM deposits x
      JOIN users u ON u.id = x.user_id
      WHERE x.status = 'completed'
        AND ($1::int IS NULL OR x.created_at >= now() - ($1::int * interval '1 day'))
      GROUP BY u.id, u.name, u.phone, u.telegram_id
      ORDER BY SUM(x.amount) DESC, MAX(x.created_at) DESC
      LIMIT $2
      `,
      [d, Math.max(1, Math.min(25, Number(limit) || 10))]
    );
    return rows;
  },

  async getTopWithdrawers(days = null, limit = 10) {
    const d = days ? Math.max(1, Math.min(3650, Number(days) || 0)) || null : null;
    const { rows } = await pool.query(
      `
      SELECT u.id, u.name, u.phone, u.telegram_id,
             SUM(x.amount)::numeric(18,2) AS total,
             COUNT(*)::int AS n,
             to_char(MAX(COALESCE(x.processed_at AT TIME ZONE 'UTC', x.updated_at)) AT TIME ZONE 'Africa/Addis_Ababa',
                     'DD Mon YYYY HH24:MI') AS last_at
      FROM withdrawals x
      JOIN users u ON u.id = x.user_id
      WHERE x.status = 'approved'
        AND ($1::int IS NULL OR COALESCE(x.processed_at AT TIME ZONE 'UTC', x.updated_at) >= now() - ($1::int * interval '1 day'))
      GROUP BY u.id, u.name, u.phone, u.telegram_id
      ORDER BY SUM(x.amount) DESC, MAX(COALESCE(x.processed_at AT TIME ZONE 'UTC', x.updated_at)) DESC
      LIMIT $2
      `,
      [d, Math.max(1, Math.min(25, Number(limit) || 10))]
    );
    return rows;
  },

  // ---------- admin: deposit / withdrawal status (Statistics > Deposit & Withdrawal Status) ----------
  // Deposits: deposits table + manual deposit requests (manual_deposit_requests: pending / rejected).
  // Withdrawals: withdrawals table only. Test bot accounts (telegram_id 1-300) are left out.
  //   auto approved   = approved row with approved_by_id NULL (the bot approved it)
  //   manual approved = approved row with approved_by_id set (an admin approved it; an approved manual
  //                     request becomes such a deposits row, so it is not counted twice)
  //   manual pending  = status pending / processing (+ pending manual deposit requests)
  //   manual rejected = status rejected (+ rejected manual deposit requests)
  // Manual requests use the amount the player said they sent (requested_amount, else amount); requests
  // with no amount at all are counted, and their number is returned as "unknown".
  // deposits: approved = 'completed';  withdrawals: approved = 'approved'.
  async getDepositWithdrawalTableStats() {
    await ensureApprovalSchema();   // manual_deposit_requests (+ requested_amount) exists
    const REAL = `JOIN users u ON u.id = x.user_id WHERE u.telegram_id NOT BETWEEN 1 AND 300`;
    const part = (table, okStatus) => `
      SELECT
        COUNT(*) FILTER (WHERE x.status = '${okStatus}' AND x.approved_by_id IS NULL)::int                  AS auto_n,
        COALESCE(SUM(x.amount) FILTER (WHERE x.status = '${okStatus}' AND x.approved_by_id IS NULL), 0)     AS auto_a,
        COUNT(*) FILTER (WHERE x.status IN ('pending', 'processing'))::int                                AS pending_n,
        COALESCE(SUM(x.amount) FILTER (WHERE x.status IN ('pending', 'processing')), 0)                   AS pending_a,
        COUNT(*) FILTER (WHERE x.status = '${okStatus}' AND x.approved_by_id IS NOT NULL)::int              AS approved_n,
        COALESCE(SUM(x.amount) FILTER (WHERE x.status = '${okStatus}' AND x.approved_by_id IS NOT NULL), 0) AS approved_a,
        COUNT(*) FILTER (WHERE x.status = 'rejected')::int                                                AS rejected_n,
        COALESCE(SUM(x.amount) FILTER (WHERE x.status = 'rejected'), 0)                                   AS rejected_a
      FROM ${table} x ${REAL}`;
    const MDR = `
      SELECT
        COUNT(*) FILTER (WHERE x.status = 'pending')::int                                                 AS pending_n,
        COALESCE(SUM(COALESCE(x.requested_amount, x.amount)) FILTER (WHERE x.status = 'pending'), 0)      AS pending_a,
        COUNT(*) FILTER (WHERE x.status = 'pending' AND COALESCE(x.requested_amount, x.amount) IS NULL)::int  AS pending_unknown,
        COUNT(*) FILTER (WHERE x.status = 'rejected')::int                                                AS rejected_n,
        COALESCE(SUM(COALESCE(x.requested_amount, x.amount)) FILTER (WHERE x.status = 'rejected'), 0)     AS rejected_a,
        COUNT(*) FILTER (WHERE x.status = 'rejected' AND COALESCE(x.requested_amount, x.amount) IS NULL)::int AS rejected_unknown
      FROM manual_deposit_requests x ${REAL}`;
    const [d, m, w] = await Promise.all([
      pool.query(part("deposits", "completed")),
      pool.query(MDR),
      pool.query(part("withdrawals", "approved"))
    ]);
    const fix = (r = {}, q = {}) => ({
      auto:     { amount: Number(r.auto_a || 0), count: Number(r.auto_n || 0) },
      pending:  { amount: Number(r.pending_a || 0) + Number(q.pending_a || 0), count: Number(r.pending_n || 0) + Number(q.pending_n || 0),
                  unknown: Number(q.pending_unknown || 0) },
      approved: { amount: Number(r.approved_a || 0), count: Number(r.approved_n || 0) },
      rejected: { amount: Number(r.rejected_a || 0) + Number(q.rejected_a || 0), count: Number(r.rejected_n || 0) + Number(q.rejected_n || 0),
                  unknown: Number(q.rejected_unknown || 0) }
    });
    return { deposits: fix(d.rows[0], m.rows[0]), withdrawals: fix(w.rows[0]) };
  },

  // ---------- admin: registered users list (newest first, paged) ----------
  // Test bot accounts (telegram_id 1-300, stress_test.js) are left out.
  //   deposits    = status 'completed' (approved), amount + count
  //   withdrawals = status 'approved', amount + count
  //   bonuses     = bonuses received (user_bonuses active/completed/expired/forfeited, same rule as the
  //                 Manage User card), amount + count, plus the current Bonus wallet balance
  // Returns the page rows plus the same totals for all (non-test) users.
  async getRegisteredUsersPage(page = 1, pageSize = 5) {
    const size = Math.max(1, Math.min(25, Number(pageSize) || 5));
    const MONEY = `
      SELECT
        COALESCE(d.n, 0)::int AS dep_n, COALESCE(d.a, 0)::numeric(18,2) AS dep_a,
        COALESCE(w.n, 0)::int AS wd_n,  COALESCE(w.a, 0)::numeric(18,2) AS wd_a,
        COALESCE(b.n, 0)::int AS bn_n,  COALESCE(b.a, 0)::numeric(18,2) AS bn_a,
        COALESCE(wb.bal, 0)::numeric(18,2) AS bn_bal`;
    const DEP = `SELECT COUNT(*) AS n, SUM(x.amount) AS a FROM deposits x WHERE x.status = 'completed'`;
    const WD  = `SELECT COUNT(*) AS n, SUM(x.amount) AS a FROM withdrawals x WHERE x.status = 'approved'`;
    const BN  = `SELECT COUNT(*) AS n, SUM(x.awarded_amount) AS a FROM user_bonuses x
                 WHERE x.status IN ('active', 'completed', 'expired', 'forfeited')`;
    const BAL = `SELECT SUM(x.bonus_balance) AS bal FROM user_wallet_balances x WHERE TRUE`;
    const REAL = `u.telegram_id NOT BETWEEN 1 AND 300`;

    // all-users totals (and the user count for paging)
    const IN_REAL = `AND x.user_id IN (SELECT id FROM real_users)`;
    const { rows: t } = await pool.query(`
      WITH real_users AS (SELECT u.id FROM users u WHERE ${REAL})
      ${MONEY}, (SELECT COUNT(*) FROM real_users)::int AS users_total
      FROM (${DEP} ${IN_REAL}) d, (${WD} ${IN_REAL}) w, (${BN} ${IN_REAL}) b, (${BAL} ${IN_REAL}) wb
    `);
    const totals = t[0] || {};
    const total = totals.users_total || 0;
    const pages = Math.max(1, Math.ceil(total / size));
    const p = Math.max(1, Math.min(pages, Number(page) || 1));

    const { rows } = await pool.query(
      `
      ${MONEY},
             u.id, u.name, u.phone, u.telegram_id, u.is_active, u.is_blocked, u.created_at,
             to_jsonb(u) ->> 'telegram_username' AS telegram_username,   -- read this way so it works before the column exists
             -- last online: same rule as the admin user card (getAdminUserLastActivity)
             GREATEST(
               u.last_seen,
               (SELECT MAX(bp.joined_at) FROM bingo_participants bp WHERE bp.user_id = u.id),
               (SELECT MAX(d2.created_at) FROM deposits d2 WHERE d2.user_id = u.id),
               (SELECT MAX(r2.created_at) FROM manual_deposit_requests r2 WHERE r2.user_id = u.id),
               (SELECT MAX(w2.created_at) FROM withdrawals w2 WHERE w2.user_id = u.id)
             ) AS last_online
      FROM users u
      LEFT JOIN LATERAL (${DEP} AND x.user_id = u.id) d ON TRUE
      LEFT JOIN LATERAL (${WD}  AND x.user_id = u.id) w ON TRUE
      LEFT JOIN LATERAL (${BN}  AND x.user_id = u.id) b ON TRUE
      LEFT JOIN LATERAL (${BAL} AND x.user_id = u.id) wb ON TRUE
      WHERE ${REAL}
      ORDER BY u.created_at DESC NULLS LAST, u.id DESC
      LIMIT $1 OFFSET $2
      `,
      [size, (p - 1) * size]
    );
    return { rows, totals, total, page: p, pages, pageSize: size };
  },

  // ---------- admin bonus management (bonus_admin.sql) ----------
  async bonusAdminCall(sql, params) {
    try {
      const { rows } = await pool.query(sql, params);
      return rows[0]?.result ?? null;
    } catch (err) {
      const m = /(INVALID: [^\n]*|HAS_AWARDS:\d+|CAMPAIGN_NOT_FOUND|GIFT_USER: \w+|Only the main admin[^\n]*)/.exec(String(err.message || ""));
      if (m) {
        const e = new Error(m[1]);
        e.bonusAdmin = m[1];
        throw e;
      }
      if (/function public\.admin_\w+.* does not exist|bonus_admin_sessions/.test(String(err.message || ""))) {
        const e = new Error("bonus_admin.sql is not installed");
        e.bonusAdmin = "NOT_INSTALLED";
        throw e;
      }
      throw err;
    }
  },

  adminListBonusCampaigns(adminUserId, filter = "all", page = 0, pageSize = 6) {
    return this.bonusAdminCall(
      "SELECT public.admin_list_bonus_campaigns($1::integer,$2::text,$3::integer,$4::integer) AS result",
      [adminUserId, filter, page, pageSize]
    );
  },
  adminGetBonusCampaign(adminUserId, id) {
    return this.bonusAdminCall("SELECT public.admin_get_bonus_campaign($1::integer,$2::bigint) AS result", [adminUserId, id]);
  },
  adminCreateBonusCampaign(adminUserId, data) {
    return this.bonusAdminCall("SELECT public.admin_create_bonus_campaign($1::integer,$2::jsonb) AS result", [adminUserId, JSON.stringify(data)]);
  },
  adminUpdateBonusCampaign(adminUserId, id, patch) {
    return this.bonusAdminCall("SELECT public.admin_update_bonus_campaign($1::integer,$2::bigint,$3::jsonb) AS result", [adminUserId, id, JSON.stringify(patch)]);
  },
  adminSetBonusCampaignActive(adminUserId, id, active) {
    return this.bonusAdminCall("SELECT public.admin_set_bonus_campaign_active($1::integer,$2::bigint,$3::boolean) AS result", [adminUserId, id, Boolean(active)]);
  },
  adminDeleteBonusCampaign(adminUserId, id) {
    return this.bonusAdminCall("SELECT public.admin_delete_bonus_campaign($1::integer,$2::bigint) AS result", [adminUserId, id]);
  },
  adminDuplicateBonusCampaign(adminUserId, id) {
    return this.bonusAdminCall("SELECT public.admin_duplicate_bonus_campaign($1::integer,$2::bigint) AS result", [adminUserId, id]);
  },
  adminBonusCampaignLog(adminUserId, id, limit = 8) {
    return this.bonusAdminCall("SELECT public.admin_bonus_campaign_log($1::integer,$2::bigint,$3::integer) AS result", [adminUserId, id, limit]);
  },

  // ---------- admin: send a bonus to one player by phone (admin_send_bonus.sql) ----------
  // the account with this phone whatever its status (the admin screen explains why it can't get a bonus);
  // when several accounts match, the usable one (active, not blocked) comes first
  async getUserByPhoneAnyStatus(phone) {
    const match = phoneMatch("phone", phone);
    if (!match) return null;
    const { rows } = await pool.query(
      `SELECT id, telegram_id, name, phone, is_active, is_blocked, is_admin, admin_role, language, created_at
       FROM users
       WHERE ${match.sql}
       ORDER BY (is_active AND NOT is_blocked) DESC, is_active DESC, id DESC
       LIMIT 1`,
      [match.value]
    );
    return rows[0] || null;
  },
  // awards through award_bonus(): financial_transactions + user_bonuses + ledger_entries + bonus wallet together.
  // requestId makes it idempotent (the same form can't pay twice).
  adminSendBonus(adminUserId, userId, amount, messageAm, messageEn, requestId) {
    return this.bonusAdminCall(
      "SELECT public.admin_send_bonus($1::integer,$2::integer,$3::numeric,$4::text,$5::text,$6::text) AS result",
      [adminUserId, userId, amount, messageAm || null, messageEn || null, requestId]
    );
  },

  // wizard / edit conversation state (survives serverless cold starts)
  async getBonusAdminSession(telegramId) {
    try {
      const { rows } = await pool.query(
        `SELECT s.admin_user_id, s.flow, s.step, s.data
         FROM public.bonus_admin_sessions s
         JOIN public.users u ON u.id = s.admin_user_id
         WHERE u.telegram_id = $1 AND s.expires_at > now()`,
        [telegramId]
      );
      return rows[0] || null;
    } catch (_) {
      return null; // table missing (bonus_admin.sql not installed) – behave as "no session"
    }
  },
  async setBonusAdminSession(adminUserId, flow, step, data = {}, ttlMinutes = 15) {
    await pool.query(
      `INSERT INTO public.bonus_admin_sessions (admin_user_id, flow, step, data, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, now() + ($5 || ' minutes')::interval)
       ON CONFLICT (admin_user_id) DO UPDATE
       SET flow = EXCLUDED.flow, step = EXCLUDED.step, data = EXCLUDED.data,
           expires_at = EXCLUDED.expires_at, updated_at = now()`,
      [adminUserId, flow, step, JSON.stringify(data), String(ttlMinutes)]
    );
  },
  async clearBonusAdminSession(adminUserId) {
    await pool.query("DELETE FROM public.bonus_admin_sessions WHERE admin_user_id = $1", [adminUserId]).catch(() => {});
  },

  async setUserBlocked(
    userId,
    isBlocked
  ) {

    const { rows } =
      await pool.query(
        `
        UPDATE users
        SET is_blocked = $1
        WHERE id = $2
          AND is_admin = FALSE
        RETURNING
          id,
          telegram_id,
          name,
          phone,
          is_blocked,
          is_active,
          is_admin
        `,
        [
          Boolean(isBlocked),
          userId
        ]
      );

    return rows[0] || null;
  },

  // ============================================================
  // USER STATISTICS
  // ============================================================

  // the player's own Statistics screen: deposits and withdrawals as approved / pending / rejected,
  // amount + count each. Same rules as the admin USER FINANCIAL STATISTICS (getUserFinancialStatistics).
  async getUserStatistics(
    telegramId
  ) {

    const { rows } =
      await pool.query(
        `SELECT id FROM users WHERE telegram_id = $1 AND is_active = TRUE LIMIT 1`,
        [telegramId]
      );

    if (!rows.length) {
      return null;
    }

    const s = await this.getUserFinancialStatistics(rows[0].id);

    if (!s) {
      return null;
    }

    return {
      ...s,
      // kept for older callers (counts only)
      totalDeposits: s.approvedDepositCount,
      pendingWithdrawals: s.pendingWithdrawalCount,
      approvedWithdrawals: s.approvedWithdrawalCount,
      rejectedWithdrawals: s.rejectedWithdrawalCount
    };
  },

  // ============================================================
  // MONEY HISTORY for the user's Statistics screens (10 rows per page)
  // ============================================================

  // deposits: payment method, reference number, amount, status, date (Ethiopia time)
  // includes manual deposit requests that are waiting or were rejected (approved ones are already in deposits)
  async getUserDepositHistory(telegramId, page = 1, pageSize = 10) {
    await ensureApprovalSchema();
    return historyPage(
      `SELECT (SELECT COUNT(*) FROM deposits d JOIN users u ON u.id = d.user_id WHERE u.telegram_id = $1)
            + (SELECT COUNT(*) FROM manual_deposit_requests r JOIN users u ON u.id = r.user_id
                WHERE u.telegram_id = $1 AND r.status IN ('pending', 'rejected')) AS n`,
      `
      SELECT * FROM (
        SELECT d.id, d.amount, d.reference, d.status, d.rejection_reason, d.created_at,
               to_char(d.created_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI') AS when_text,
               pm.amharic_name AS method_name, pm.name AS method_name_en, pm.emoji AS method_emoji
        FROM deposits d
        JOIN users u ON u.id = d.user_id
        LEFT JOIN payment_accounts pa ON pa.id = d.payment_account_id
        LEFT JOIN payment_methods pm ON pm.id = COALESCE(pa.payment_method_id, d.deposit_method_id)
        WHERE u.telegram_id = $1
        UNION ALL
        SELECT r.id, r.amount, r.reference, r.status, r.rejection_reason, r.created_at,
               to_char(r.created_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI'),
               pm.amharic_name, pm.name, pm.emoji
        FROM manual_deposit_requests r
        JOIN users u ON u.id = r.user_id
        LEFT JOIN payment_methods pm ON pm.id = r.payment_method_id
        WHERE u.telegram_id = $1 AND r.status IN ('pending', 'rejected')
      ) x
      ORDER BY x.created_at DESC, x.id DESC
      LIMIT $2 OFFSET $3
      `,
      [telegramId], page, pageSize
    );
  },

  // withdrawals: payment method, account number, amount, status, date
  async getUserWithdrawalHistory(telegramId, page = 1, pageSize = 10) {
    return historyPage(
      `SELECT COUNT(*) AS n FROM withdrawals w JOIN users u ON u.id = w.user_id WHERE u.telegram_id = $1`,
      `
      SELECT w.id, w.amount, w.account_number, w.status, w.rejection_reason,
             to_char(w.created_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI') AS when_text,
             pm.amharic_name AS method_name, pm.name AS method_name_en, pm.emoji AS method_emoji
      FROM withdrawals w
      JOIN users u ON u.id = w.user_id
      LEFT JOIN payment_methods pm ON pm.id = w.payment_method_id
      WHERE u.telegram_id = $1
      ORDER BY w.created_at DESC, w.id DESC
      LIMIT $2 OFFSET $3
      `,
      [telegramId], page, pageSize
    );
  },

  // transfers the user sent or received: the other person's name and phone, amount, wallet, date
  async getUserTransferHistory(telegramId, page = 1, pageSize = 10) {
    return historyPage(
      `SELECT COUNT(*) AS n FROM transfers t JOIN users u ON u.id IN (t.sender_user_id, t.receiver_user_id)
       WHERE u.telegram_id = $1`,
      `
      SELECT t.id, t.amount, t.wallet_type, t.status,
             (t.sender_user_id = u.id) AS sent,
             to_char(t.created_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI') AS when_text,
             o.name AS other_name, o.phone AS other_phone
      FROM transfers t
      JOIN users u ON u.id IN (t.sender_user_id, t.receiver_user_id)
      JOIN users o ON o.id = CASE WHEN t.sender_user_id = u.id THEN t.receiver_user_id ELSE t.sender_user_id END
      WHERE u.telegram_id = $1
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT $2 OFFSET $3
      `,
      [telegramId], page, pageSize
    );
  },

  // bonuses received: campaign, amount, what is left, wagering progress, expiry, status
  async getUserBonusHistory(telegramId, page = 1, pageSize = 10) {
    return historyPage(
      `SELECT COUNT(*) AS n FROM user_bonuses b JOIN users u ON u.id = b.user_id WHERE u.telegram_id = $1`,
      `
      SELECT b.id, b.status, b.awarded_amount, b.remaining_amount,
             b.wagering_requirement, b.wagering_progress, b.converted_amount,
             to_char(COALESCE(b.awarded_at, b.created_at) AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI') AS when_text,
             to_char(b.expires_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon HH24:MI') AS expires_text,
             c.name AS campaign_name
      FROM user_bonuses b
      JOIN users u ON u.id = b.user_id
      LEFT JOIN bonus_campaigns c ON c.id = b.campaign_id
      WHERE u.telegram_id = $1
      ORDER BY COALESCE(b.awarded_at, b.created_at) DESC, b.id DESC
      LIMIT $2 OFFSET $3
      `,
      [telegramId], page, pageSize
    );
  },

  async getUserFinancialStatistics(
    userId
  ) {

    // manual_deposit_requests is created lazily; make sure it (and requested_amount) exists
    await ensureApprovalSchema();

    // Deposits
    //   approved = deposits credited to the wallet (auto-verified and admin-approved manual
    //              ones both end as deposits.status 'completed')
    //   pending  = manual requests waiting for a deposit admin + deposits rows not finished yet
    //   rejected = manual requests a deposit admin rejected
    //   Manual requests use the amount the player said they sent (requested_amount). Requests
    //   made before that column existed have no amount: they are counted in *_unknown.
    // Withdrawals: pending = pending/processing, approved, rejected (amount + count each)
    const { rows } =
      await pool.query(
        `
        WITH
        dep AS (
          SELECT
            COUNT(*) FILTER (WHERE status = 'completed')                        AS approved_count,
            COALESCE(SUM(amount) FILTER (WHERE status = 'completed'), 0)        AS approved_amount,
            COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))         AS pending_count,
            COALESCE(SUM(amount) FILTER (WHERE status IN ('pending', 'processing')), 0) AS pending_amount
          FROM deposits
          WHERE user_id = $1
        ),
        mdr AS (
          SELECT
            COUNT(*) FILTER (WHERE status = 'pending')                                    AS pending_count,
            COALESCE(SUM(requested_amount) FILTER (WHERE status = 'pending'), 0)          AS pending_amount,
            COUNT(*) FILTER (WHERE status = 'pending' AND requested_amount IS NULL)       AS pending_unknown,
            COUNT(*) FILTER (WHERE status = 'rejected')                                   AS rejected_count,
            COALESCE(SUM(requested_amount) FILTER (WHERE status = 'rejected'), 0)         AS rejected_amount,
            COUNT(*) FILTER (WHERE status = 'rejected' AND requested_amount IS NULL)      AS rejected_unknown
          FROM manual_deposit_requests
          WHERE user_id = $1
        ),
        wd AS (
          SELECT
            COUNT(*) FILTER (WHERE status IN ('pending', 'processing'))                   AS pending_count,
            COALESCE(SUM(amount) FILTER (WHERE status IN ('pending', 'processing')), 0)   AS pending_amount,
            COUNT(*) FILTER (WHERE status = 'approved')                                   AS approved_count,
            COALESCE(SUM(amount) FILTER (WHERE status = 'approved'), 0)                   AS approved_amount,
            COUNT(*) FILTER (WHERE status = 'rejected')                                   AS rejected_count,
            COALESCE(SUM(amount) FILTER (WHERE status = 'rejected'), 0)                   AS rejected_amount
          FROM withdrawals
          WHERE user_id = $1
        )
        SELECT
          dep.approved_count                       AS approved_deposit_count,
          dep.approved_amount                      AS approved_deposit_amount,
          dep.pending_count + mdr.pending_count    AS pending_deposit_count,
          dep.pending_amount + mdr.pending_amount  AS pending_deposit_amount,
          mdr.pending_unknown                      AS pending_deposit_unknown,
          mdr.rejected_count                       AS rejected_deposit_count,
          mdr.rejected_amount                      AS rejected_deposit_amount,
          mdr.rejected_unknown                     AS rejected_deposit_unknown,
          wd.pending_count                         AS pending_withdrawal_count,
          wd.pending_amount                        AS pending_withdrawal_amount,
          wd.approved_count                        AS approved_withdrawal_count,
          wd.approved_amount                       AS approved_withdrawal_amount,
          wd.rejected_count                        AS rejected_withdrawal_count,
          wd.rejected_amount                       AS rejected_withdrawal_amount
        FROM users u, dep, mdr, wd
        WHERE u.id = $1
        `,
        [userId]
      );

    if (!rows.length) {
      return null;
    }

    const r = rows[0];
    const n = (v) => Number(v || 0);

    return {
      // kept for older callers: approved (completed) deposits only
      totalDepositAmount: n(r.approved_deposit_amount),

      approvedDepositAmount: n(r.approved_deposit_amount),
      approvedDepositCount: n(r.approved_deposit_count),
      pendingDepositAmount: n(r.pending_deposit_amount),
      pendingDepositCount: n(r.pending_deposit_count),
      pendingDepositUnknown: n(r.pending_deposit_unknown),
      rejectedDepositAmount: n(r.rejected_deposit_amount),
      rejectedDepositCount: n(r.rejected_deposit_count),
      rejectedDepositUnknown: n(r.rejected_deposit_unknown),

      approvedWithdrawalAmount: n(r.approved_withdrawal_amount),
      approvedWithdrawalCount: n(r.approved_withdrawal_count),
      pendingWithdrawalAmount: n(r.pending_withdrawal_amount),
      pendingWithdrawalCount: n(r.pending_withdrawal_count),
      rejectedWithdrawalAmount: n(r.rejected_withdrawal_amount),
      rejectedWithdrawalCount: n(r.rejected_withdrawal_count)
    };
  },

 
  async getAdminStatistics() {

    await ensureApprovalSchema();

    const { rows } =
      await pool.query(
        `
        SELECT

          (SELECT COUNT(*) FROM deposits WHERE status = 'completed') AS completed_deposits,
          (SELECT COALESCE(SUM(amount), 0) FROM deposits WHERE status = 'completed') AS completed_deposit_amount,
          (SELECT COUNT(*) FROM deposits d WHERE d.status = 'completed'
              AND EXISTS (SELECT 1 FROM manual_deposit_requests r WHERE r.deposit_id = d.id)) AS manual_approved_deposits,
          (SELECT COUNT(*) FROM manual_deposit_requests WHERE status = 'pending') AS manual_pending_deposits,
          (SELECT COUNT(*) FROM manual_deposit_requests WHERE status = 'rejected') AS manual_rejected_deposits,

          (
            SELECT COUNT(*)
            FROM withdrawals
            WHERE status IN ('pending', 'processing')            
          ) AS pending_withdrawals,

          (
            SELECT COUNT(*)
            FROM withdrawals
            WHERE status = 'approved'
          ) AS approved_withdrawals,

          (
            SELECT COUNT(*)
            FROM withdrawals
            WHERE status = 'rejected'
          ) AS rejected_withdrawals,

          (
            SELECT COUNT(*)
            FROM users
            WHERE is_active = TRUE              
          ) AS active_users,

          (
            SELECT COUNT(*)
            FROM users
            WHERE is_active = FALSE
          ) AS inactive_users,

          (
            SELECT COUNT(*)
            FROM users
            WHERE is_blocked = TRUE
          ) AS blocked_users,

          (
            SELECT COUNT(*)
            FROM users
            WHERE is_admin = TRUE
              AND is_active = TRUE
              AND is_blocked = FALSE
              AND admin_role = 'main'
          ) AS main_admin,                
                    
          (
            SELECT COUNT(*)
            FROM users
            WHERE is_admin = TRUE
              AND is_active = TRUE
              AND is_blocked = FALSE
              AND admin_role = 'statistics'
          ) AS statistics_admin,

          (
            SELECT COUNT(*)
            FROM users
            WHERE is_admin = TRUE
              AND is_active = TRUE
              AND is_blocked = FALSE
              AND admin_role = 'withdrawal'
          ) AS withdrawal_admin,

          (
            SELECT COUNT(*)
            FROM users
            WHERE is_admin = TRUE
              AND is_active = TRUE
              AND is_blocked = FALSE
              AND admin_role = 'broadcast'
          ) AS broadcast_admin,

          (
            SELECT COUNT(*)
            FROM users
            WHERE is_admin = TRUE
              AND is_active = TRUE
              AND is_blocked = FALSE
              AND admin_role = 'deposit'
          ) AS deposit_admin
        `
      );

    const r = rows[0];

    return {
      completedDeposits: Number(r.completed_deposits || 0),
      completedDepositAmount: Number(r.completed_deposit_amount || 0),
      manualApprovedDeposits: Number(r.manual_approved_deposits || 0),
      manualPendingDeposits: Number(r.manual_pending_deposits || 0),
      manualRejectedDeposits: Number(r.manual_rejected_deposits || 0),

      pendingWithdrawals:
        Number(
          r.pending_withdrawals || 0
        ),

      approvedWithdrawals:
        Number(
          r.approved_withdrawals || 0
        ),

      rejectedWithdrawals:
        Number(
          r.rejected_withdrawals || 0
        ),
      
      activeUsers:
        Number(
          r.active_users || 0
        ),

      inactiveUsers:
        Number(
          r.inactive_users || 0
        ),

      blockedUsers:
        Number(
          r.blocked_users || 0
        ),

      mainAdmin:
        Number(
          r.main_admin || 0
        ),

        statisticsAdmin:
        Number(
          r.statistics_admin || 0
        ),
      
        withdrawalAdmin:
        Number(
          r.withdrawal_admin || 0
        ),

        broadcastAdmin:
        Number(
          r.broadcast_admin || 0
        ),

        depositAdmin:
        Number(
          r.deposit_admin || 0
        )
      
    };
  },

  // ============================================================
  // WITHDRAWALS
  // ============================================================

async createWithdrawal(
  telegramId,
  paymentMethodId,
  accountNumber,
  amount,
  accountName = null
) {
  const methodId = toPositiveInteger(
    paymentMethodId,
    "paymentMethodId"
  );

  const withdrawalAmount =
    toPositiveAmount(amount);

  if (withdrawalAmount < 10) {
    return {
      success: false,
      message: "Withdrawal amount must be at least 10 ETB."
    };
  }

  const cleanAccount =
    String(accountNumber ?? "")
      .trim()
      .replace(/[\s\-()]/g, "");

  if (!/^\d{1,50}$/.test(cleanAccount)) {
    return {
      success: false,
      message: "Invalid account number."
    };
  }

  // Name of the owner of the account / phone number (shown to the admin who pays it)
  const cleanAccountName =
    accountName == null
      ? null
      : String(accountName).trim().replace(/\s+/g, " ").slice(0, 100);

  if (accountName != null && cleanAccountName.length < 2) {
    return {
      success: false,
      message: "Invalid account name."
    };
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /*
     * ============================================================
     * 1. Lock and verify the user
     * ============================================================
     *
     * The user row is locked for the entire transaction.
     *
     * We do NOT use users.balance for financial authorization.
     * The wallet reservation function is responsible for checking
     * and reserving the actual available balance.
     */
    const userResult = await client.query(
      `
      SELECT
        id,
        telegram_id,
        name
      FROM users
      WHERE telegram_id = $1
        AND is_active = TRUE
        AND is_blocked = FALSE
      FOR UPDATE
      `,
      [telegramId]
    );

    if (userResult.rowCount !== 1) {
      throw new Error(
        "Account not found or blocked."
      );
    }

    const user = userResult.rows[0];

    // admin restriction (this user, or withdrawals paused for everyone)
    await assertFinancialAllowed(client, user.id, "withdraw");

    // withdrawal safety (safety_dashboard.sql): daily limits, cooldown after a deposit; large / suspicious requests are flagged for a main admin
    const riskResult = await client.query(
      "SELECT blocked, code, detail, needs_review, flags FROM public.check_withdrawal_risk($1::integer, $2::numeric)",
      [user.id, withdrawalAmount]
    );
    const risk = riskResult.rows[0] || { blocked: false, needs_review: false, flags: [] };
    if (risk.blocked) {
      throw new Error(`WITHDRAW_BLOCKED:${risk.code}:${risk.detail || ""}`);
    }

    /*
     * ============================================================
     * 2. Verify payment method
     * ============================================================
     */
    const methodResult = await client.query(
      `
      SELECT
        id,
        name,
        amharic_name,
        emoji
      FROM payment_methods
      WHERE id = $1
        AND is_active = TRUE
      `,
      [methodId]
    );

    if (methodResult.rowCount !== 1) {
      throw new Error(
        "Payment method not found or inactive."
      );
    }

    const paymentMethod =
      methodResult.rows[0];

    /*
     * ============================================================
     * 3. Create withdrawal request
     * ============================================================
     *
     * The withdrawal starts as pending.
     *
     * The user's money is NOT considered successfully reserved
     * until reserve_withdrawal_from_main() succeeds below.
     *
     * Everything is inside one DB transaction, so if the wallet
     * reservation fails, this INSERT is rolled back as well.
     */
    const withdrawalResult =
      await client.query(
        `
        INSERT INTO withdrawals (
          user_id,
          payment_method_id,
          payment_account_id,
          approved_by_id,
          rejected_by_id,
          account_number,
          account_name,
          amount,
          status,
          rejection_reason,
          claimed_by_id,
          claimed_at,
          processed_at,
          created_at,
          updated_at
        )
        VALUES (
          $1,
          $2,
          NULL,
          NULL,
          NULL,
          $3,
          $5,
          $4,
          'pending',
          NULL,
          NULL,
          NULL,
          NULL,
          NOW(),
          NOW()
        )
        RETURNING *
        `,
        [
          user.id,
          paymentMethod.id,
          cleanAccount,
          withdrawalAmount,
          cleanAccountName
        ]
      );

    if (withdrawalResult.rowCount !== 1) {
      throw new Error(
        "Could not create withdrawal request."
      );
    }

    const withdrawal =
      withdrawalResult.rows[0];

    if (risk.needs_review) {
      await client.query(
        "UPDATE withdrawals SET needs_review = TRUE, risk_flags = $2::text[] WHERE id = $1",
        [withdrawal.id, risk.flags || []]
      );
      withdrawal.needs_review = true;
      withdrawal.risk_flags = risk.flags || [];
    }

    /*
     * ============================================================
     * 4. Reserve money from the user's main wallet
     * ============================================================
     *
     * IMPORTANT:
     *
     * reserve_withdrawal_from_main() should atomically:
     *
     *   - lock the appropriate wallet/balance row
     *   - verify sufficient available funds
     *   - deduct/reserve the withdrawal amount
     *   - create the financial transaction
     *   - return the financial transaction ID
     *
     * It must raise an exception if the reservation cannot be made.
     */
    const reservationResult =
      await client.query(
        `
        SELECT reserve_withdrawal_from_main(
          $1,
          $2,
          $3,
          $4,
          $5
        ) AS transaction_id
        `,
        [
          user.id,
          withdrawalAmount,
          withdrawal.id,
          `withdrawal:reserve:${withdrawal.id}`,
          `Withdrawal request #${withdrawal.id}`
        ]
      );

    const transactionId =
      reservationResult.rows[0]?.transaction_id;

    if (!transactionId) {
      throw new Error(
        "Withdrawal reservation transaction was not created."
      );
    }

    /*
     * ============================================================
     * 5. Verify the ledger transaction
     * ============================================================
     *
     * This is defensive validation.
     *
     * We expect the reservation function to create:
     *
     *   type   = withdrawal
     *   status = completed
     *
     * If that isn't true, the entire transaction is rolled back.
     */
    const financialTransactionResult =
      await client.query(
        `
        SELECT
          id,
          type,
          status
        FROM financial_transactions
        WHERE id = $1
        FOR UPDATE
        `,
        [transactionId]
      );

    if (financialTransactionResult.rowCount !== 1) {
      throw new Error(
        "Withdrawal reservation transaction not found."
      );
    }

    const financialTransaction =
      financialTransactionResult.rows[0];

    if (
      financialTransaction.type !==
      "withdrawal"
    ) {
      throw new Error(
        "Withdrawal reservation has an invalid transaction type."
      );
    }

    if (
      financialTransaction.status !==
      "completed"
    ) {
      throw new Error(
        "Withdrawal reservation transaction is not completed."
      );
    }

    /*
     * ============================================================
     * 6. Connect withdrawal to ledger transaction
     * ============================================================
     */
    const linkResult =
      await client.query(
        `
        UPDATE withdrawals
        SET
          transaction_id = $1,
          updated_at = NOW()
        WHERE id = $2
          AND transaction_id IS NULL
        RETURNING *
        `,
        [
          transactionId,
          withdrawal.id
        ]
      );

    if (linkResult.rowCount !== 1) {
      throw new Error(
        "Could not link withdrawal to financial transaction."
      );
    }

    const finalWithdrawal =
      linkResult.rows[0];

    /*
     * ============================================================
     * 7. Read current wallet balances
     * ============================================================
     *
     * This is only for returning the balances to the caller.
     *
     * Financial authorization/reservation has already happened
     * inside reserve_withdrawal_from_main().
     */
    const balanceResult =
      await client.query(
        `
        SELECT
          main_balance,
          play_balance,
          total_balance
        FROM user_wallet_balances
        WHERE user_id = $1
        `,
        [user.id]
      );

    if (balanceResult.rowCount !== 1) {
      throw new Error(
        "User wallet balance record not found."
      );
    }

    const balances =
      balanceResult.rows[0];

    /*
     * ============================================================
     * 8. Commit
     * ============================================================
     *
     * At this point:
     *
     *   withdrawal       = pending
     *   user's funds     = reserved/deducted
     *   ledger entry     = completed
     *   transaction link = established
     *
     * If COMMIT fails, nothing should be considered successful.
     */
    await client.query("COMMIT");

    /*
     * ============================================================
     * 9. Return result
     * ============================================================
     */
    return {
      success: true,

      withdrawal: {
        ...finalWithdrawal,
        transaction_id: transactionId
      },

      withdrawal_id:
        finalWithdrawal.id,

      user_id:
        user.id,

      telegram_id:
        user.telegram_id,

      user_name:
        user.name,

      amount:
        withdrawalAmount,

      payment_method_id:
        paymentMethod.id,

      payment_method_name:
        paymentMethod.name,

      payment_method_amharic_name:
        paymentMethod.amharic_name,

      payment_method_emoji:
        paymentMethod.emoji,

      account_number:
        cleanAccount,

      account_name:
        cleanAccountName,

      transaction_id:
        transactionId,

      main_balance:
        Number(balances.main_balance),

      play_balance:
        Number(balances.play_balance),

      total_balance:
        Number(balances.total_balance)
    };

  } catch (err) {
    /*
     * Any error anywhere above rolls back:
     *
     *   - withdrawal INSERT
     *   - wallet reservation
     *   - financial transaction
     *   - withdrawal/transaction link
     */
    await safeRollback(client);

    const blockedFeature = parseFeatureDisabled(err);
    const safety = /^WITHDRAW_BLOCKED:([A-Z_]+):(.*)$/.exec(String((err && err.message) || ""));
    if (safety) {
      return {
        success: false,
        code: "WITHDRAW_BLOCKED",
        reason: safety[1],
        detail: safety[2],
        message: "Withdrawal is not possible right now (" + safety[1] + ")."
      };
    }
    if (!blockedFeature) console.error(
      "createWithdrawal error:",
      err
    );

    if (blockedFeature) {
      return {
        success: false,
        code: "FEATURE_DISABLED",
        feature: blockedFeature.feature,
        scope: blockedFeature.scope,
        message:
          blockedFeature.scope === "system"
            ? "የወጪ አገልግሎት ለጊዜው ተዘግቷል። እባክዎ ቆይተው ይሞክሩ።"
            : "የወጪ አገልግሎት ለእርስዎ አካውንት ተገድቧል። እባክዎ ድጋፍን ያነጋግሩ።"
      };
    }
    return {
      success: false,
      message:
        err?.message ||
        "Could not create withdrawal request."
    };

  } finally {
    client.release();
  }
},

  async claimPendingWithdrawals(
  adminTelegramId,
  paymentMethodId = null,
  limit = 10
) {
  const safeLimit = Math.min(
    Math.max(Number(limit) || 10, 1),
    50
  );

  const methodId = paymentMethodId
    ? toPositiveInteger(
        paymentMethodId,
        "paymentMethodId"
      )
    : null;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /*
     * Verify admin.
     */
    const adminResult = await client.query(
      `
      SELECT id, name, telegram_id, admin_role
      FROM users
      WHERE telegram_id = $1
        AND is_admin = TRUE
        AND is_active = TRUE
        AND is_blocked = FALSE
      LIMIT 1
      `,
      [adminTelegramId]
    );

    if (!adminResult.rows.length) {
      await client.query("ROLLBACK");

      return {
        success: false,
        message: "Admin account not found."
      };
    }

    const admin = adminResult.rows[0];

    /*
     * 5-minute lease.
     *
     * Expired processing requests become claimable again.
     */
    const result = await client.query(
      `
              WITH candidates AS (
            SELECT
                w.id
            FROM withdrawals w
            WHERE
                (
                    w.status = 'pending'
                    OR (
                        w.status = 'processing'
                        AND w.claimed_at IS NOT NULL
                        AND w.claimed_at < NOW() - INTERVAL '5 minutes'
                    )
                )
                AND (
                    $1::bigint IS NULL
                    OR w.payment_method_id = $1
                )
                AND (w.needs_review = FALSE OR $4::boolean)   -- flagged requests (large / suspicious) go to a MAIN admin only
            ORDER BY
                w.created_at ASC,
                w.id ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $2
        ),
        claimed AS (
            UPDATE withdrawals w
            SET
                status = 'processing',
                claimed_by_id = $3,
                claimed_at = NOW(),
                updated_at = NOW()
            FROM candidates c
            WHERE w.id = c.id
            RETURNING w.*
        )
        SELECT
            c.*,
            u.name
        FROM claimed c
        JOIN users u
            ON u.id = c.user_id
        ORDER BY
            c.created_at ASC,
            c.id ASC
      `,
      [
        methodId,
        safeLimit,
        admin.id,
        admin.admin_role === "main"
      ]
    );

    await client.query("COMMIT");

    return {
      success: true,
      admin_id: admin.id,
      withdrawals: result.rows,
      count: result.rows.length
    };

  } catch (err) {
    await safeRollback(client);

    console.error(
      "claimPendingWithdrawals error:",
      err
    );

    return {
      success: false,
      message: "Could not claim withdrawals."
    };

  } finally {
    client.release();
  }
},
  
async getPendingWithdrawals(
  limit = 10,
  paymentMethodId = null
) {
  const safeLimit = Math.min(
    Math.max(Number(limit) || 10, 1),
    100
  );

  const methodId = paymentMethodId
    ? toPositiveInteger(
        paymentMethodId,
        "paymentMethodId"
      )
    : null;

  const { rows } = await pool.query(
    `
    SELECT
      w.id,
      w.user_id,
      w.payment_method_id,
      w.payment_account_id,

      w.account_number,
      w.account_name,
      w.amount,
      w.status,
      w.rejection_reason,

      w.created_at,
      w.updated_at,

      u.telegram_id,
      u.name,
      u.phone,

      pm.name AS payment_method,
      pm.amharic_name AS payment_method_amharic,
      pm.emoji AS payment_method_emoji

    FROM withdrawals w

    JOIN users u
      ON u.id = w.user_id

    LEFT JOIN payment_methods pm
      ON pm.id = w.payment_method_id

    WHERE w.status IN ('pending', 'processing')

      AND (
        $1::bigint IS NULL
        OR w.payment_method_id = $1
      )

    ORDER BY
      w.created_at ASC,
      w.id ASC

    LIMIT $2
    `,
    [
      methodId,
      safeLimit
    ]
  );

  return rows;
},
  async renewWithdrawalClaim(
  withdrawalId,
  adminTelegramId
) {
  const result = await pool.query(
    `
    UPDATE withdrawals w
    SET
      claimed_at = NOW(),
      updated_at = NOW()
    FROM users admin
    WHERE w.id = $1
      AND admin.telegram_id = $2
      AND admin.is_admin = TRUE
      AND admin.is_active = TRUE
      AND w.status = 'processing'
      AND w.claimed_by_id = admin.id
    RETURNING w.*
    `,
    [
      withdrawalId,
      adminTelegramId
    ]
  );

  if (!result.rows.length) {
    return {
      success: false,
      message:
        "Withdrawal is not owned by this admin or no longer processing."
    };
  }

  return {
    success: true,
    withdrawal: result.rows[0]
  };
},
async getWithdrawalHistory(
  telegramId,
  limit = 20,
  offset = 0
) {
  const safeLimit = Math.min(
    Math.max(Number(limit) || 20, 1),
    100
  );

  const safeOffset = Math.max(
    Number(offset) || 0,
    0
  );

  const { rows } = await pool.query(
    `
    SELECT
      w.id,
      w.amount,
      w.account_number,
      w.account_name,

      w.status,
      w.rejection_reason,

      w.payment_method_id,
      w.payment_account_id,

      w.approved_by_id,
      w.rejected_by_id,

      w.created_at,
      w.updated_at,
      w.processed_at,

      pm.name AS payment_method,
      pm.amharic_name AS payment_method_amharic,
      pm.emoji AS payment_method_emoji,

      pa.account_number AS payment_account_number,
      pa.account_name AS payment_account_name,

      approved_admin.name AS approved_by_name,
      rejected_admin.name AS rejected_by_name

    FROM withdrawals w

    JOIN users u
      ON u.id = w.user_id

    LEFT JOIN payment_methods pm
      ON pm.id = w.payment_method_id

    LEFT JOIN payment_accounts pa
      ON pa.id = w.payment_account_id

    LEFT JOIN users approved_admin
      ON approved_admin.id = w.approved_by_id

    LEFT JOIN users rejected_admin
      ON rejected_admin.id = w.rejected_by_id

    WHERE u.telegram_id = $1

    ORDER BY
      w.created_at DESC,
      w.id DESC

    LIMIT $2
    OFFSET $3
    `,
    [
      telegramId,
      safeLimit,
      safeOffset
    ]
  );

  return rows;
},

  async getAdminWithdrawalHistory(
  adminTelegramId,
  limit = 50,
  offset = 0
) {
  const safeLimit = Math.min(
    Math.max(Number(limit) || 50, 1),
    100
  );

  const safeOffset = Math.max(
    Number(offset) || 0,
    0
  );

  const { rows } = await pool.query(
    `
    SELECT
      w.id,
      w.user_id,
      w.account_number,
      w.account_name,
      w.amount,
      w.status,
      w.rejection_reason,

      w.payment_method_id,
      w.payment_account_id,

      w.approved_by_id,
      w.rejected_by_id,

      w.created_at,
      w.processed_at,
      w.updated_at,

      u.telegram_id AS user_telegram_id,
      u.name AS user_name,

      pm.name AS payment_method,
      pm.amharic_name AS payment_method_amharic,
      pm.emoji AS payment_method_emoji,

      pa.account_number AS payment_account_number,

      approved_admin.name AS approved_by_name,
      rejected_admin.name AS rejected_by_name

    FROM withdrawals w

    JOIN users u
      ON u.id = w.user_id

    LEFT JOIN payment_methods pm
      ON pm.id = w.payment_method_id

    LEFT JOIN payment_accounts pa
      ON pa.id = w.payment_account_id

    LEFT JOIN users approved_admin
      ON approved_admin.id = w.approved_by_id

    LEFT JOIN users rejected_admin
      ON rejected_admin.id = w.rejected_by_id

    JOIN users requesting_admin
      ON requesting_admin.telegram_id = $1
      AND requesting_admin.is_admin = TRUE
      AND requesting_admin.is_active = TRUE
      AND requesting_admin.is_blocked = FALSE

    WHERE
      w.approved_by_id = requesting_admin.id
      OR w.rejected_by_id = requesting_admin.id

    ORDER BY
      w.processed_at DESC NULLS LAST,
      w.id DESC

    LIMIT $2
    OFFSET $3
    `,
    [
      adminTelegramId,
      safeLimit,
      safeOffset
    ]
  );

  return rows;
},
  
  async approveWithdrawal(
  withdrawalId,
  adminTelegramId,
  paymentAccountId
) {
  const withdrawalIdNum =
    toPositiveInteger(
      withdrawalId,
      "withdrawalId"
    );

  const accountId =
    toPositiveInteger(
      paymentAccountId,
      "paymentAccountId"
    );

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /*
     * ============================================================
     * 1. Verify admin
     * ============================================================
     */
    const adminResult = await client.query(
      `
      SELECT
        id,
        telegram_id,
        name,
        admin_role
      FROM users
      WHERE telegram_id = $1
        AND is_admin = TRUE
        AND is_active = TRUE
        AND is_blocked = FALSE
      LIMIT 1
      `,
      [adminTelegramId]
    );

    if (adminResult.rowCount !== 1) {
      throw new Error(
        "Admin account not found."
      );
    }

    const admin =
      adminResult.rows[0];

    /*
     * ============================================================
     * 2. Lock the withdrawal
     * ============================================================
     *
     * IMPORTANT:
     *
     * We lock ONLY the withdrawal row here.
     *
     * We do not need to lock the user's wallet because the user's
     * withdrawal amount was already reserved when the withdrawal
     * was created.
     */
    const withdrawalResult =
      await client.query(
        `
        SELECT
          w.*,
          u.telegram_id,
          u.name
        FROM withdrawals w
        JOIN users u
          ON u.id = w.user_id
        WHERE w.id = $1
        FOR UPDATE OF w
        `,
        [withdrawalIdNum]
      );

    if (withdrawalResult.rowCount !== 1) {
      throw new Error(
        "Withdrawal request not found."
      );
    }

    const withdrawal =
      withdrawalResult.rows[0];

    /*
     * ============================================================
     * 3. Verify withdrawal state
     * ============================================================
     */
    if (withdrawal.status !== "processing") {
      throw new Error(
        `Withdrawal is not being processed. Current status: ${withdrawal.status}`
      );
    }

    // large / suspicious requests (needs_review) can only be paid by a MAIN admin
    if (withdrawal.needs_review === true && admin.admin_role !== "main") {
      throw new Error(
        "This withdrawal needs a main admin to approve it (" + ((withdrawal.risk_flags || []).join(", ") || "review") + ")."
      );
    }

    /*
     * ============================================================
     * 4. Verify the admin who claimed the withdrawal
     * ============================================================
     */
    if (
      Number(withdrawal.claimed_by_id) !==
      Number(admin.id)
    ) {
      throw new Error(
        "This withdrawal is assigned to another admin."
      );
    }

    /*
     * ============================================================
     * 5. Verify claim lease
     * ============================================================
     */
    const claimedAt =
      withdrawal.claimed_at
        ? new Date(withdrawal.claimed_at)
        : null;

    if (
      !claimedAt ||
      Number.isNaN(claimedAt.getTime())
    ) {
      throw new Error(
        "This withdrawal has an invalid claim timestamp."
      );
    }

    const CLAIM_TIMEOUT_MS =
      5 * 60 * 1000;

    const claimAge =
      Date.now() -
      claimedAt.getTime();

    if (claimAge > CLAIM_TIMEOUT_MS) {
      throw new Error(
        "This withdrawal claim has expired. Please claim it again."
      );
    }

    /*
     * ============================================================
     * 6. Validate withdrawal amount
     * ============================================================
     */
    const amount =
      Number(withdrawal.amount);

    if (
      !Number.isFinite(amount) ||
      amount <= 0
    ) {
      throw new Error(
        "Invalid withdrawal amount."
      );
    }

    /*
     * ============================================================
     * 7. Make sure the withdrawal has a reservation transaction
     * ============================================================
     *
     * The user's funds should already have been reserved by
     * createWithdrawal().
     *
     * Therefore an approved withdrawal must have a linked
     * financial transaction.
     */
    if (!withdrawal.transaction_id) {
      throw new Error(
        "Withdrawal has no reservation transaction."
      );
    }

    /*
     * ============================================================
     * 8. Verify the reservation transaction
     * ============================================================
     */
    const transactionResult =
      await client.query(
        `
        SELECT
          id,
          type,
          status
        FROM financial_transactions
        WHERE id = $1
        FOR UPDATE
        `,
        [withdrawal.transaction_id]
      );

    if (transactionResult.rowCount !== 1) {
      throw new Error(
        "Withdrawal reservation transaction not found."
      );
    }

    const financialTransaction =
      transactionResult.rows[0];

    if (
      financialTransaction.type !==
      "withdrawal"
    ) {
      throw new Error(
        "Withdrawal has an invalid financial transaction type."
      );
    }

    if (
      financialTransaction.status !==
      "completed"
    ) {
      throw new Error(
        "Withdrawal reservation transaction is not completed."
      );
    }

    /*
     * ============================================================
     * 9. Lock payment account
     * ============================================================
     *
     * This is critical.
     *
     * Multiple admins may be processing different withdrawals
     * using the same payment account.
     *
     * FOR UPDATE prevents two transactions from spending the
     * same payment-account balance concurrently.
     */
    const accountResult =
      await client.query(
        `
        SELECT
          id,
          payment_method_id,
          account_number,
          account_name,
          balance,
          is_active,
          is_removed
        FROM payment_accounts
        WHERE id = $1
        FOR UPDATE
        `,
        [accountId]
      );

    if (accountResult.rowCount !== 1) {
      throw new Error(
        "Payment account not found."
      );
    }

    const account =
      accountResult.rows[0];

    /*
     * ============================================================
     * 10. Validate payment account
     * ============================================================
     */
    if (
      !account.is_active ||
      account.is_removed
    ) {
      throw new Error(
        "Selected payment account is inactive or removed."
      );
    }

    /*
     * The payment account must belong to the same payment method
     * selected by the user.
     */
    if (
      Number(account.payment_method_id) !==
      Number(withdrawal.payment_method_id)
    ) {
      throw new Error(
        "Payment account does not match the withdrawal payment method."
      );
    }

    /*
     * ============================================================
     * 11. Check payment account balance
     * ============================================================
     */
    const accountBalance =
      Number(account.balance);

    if (
      !Number.isFinite(accountBalance) ||
      accountBalance < 0
    ) {
      throw new Error(
        "Payment account has an invalid balance."
      );
    }

    if (accountBalance < amount) {
      throw new Error(
        "Insufficient payment-account balance."
      );
    }

    /*
     * ============================================================
     * 12. Deduct payment account
     * ============================================================
     *
     * The payment account is already locked with FOR UPDATE.
     *
     * We also use RETURNING to obtain the actual resulting balance
     * from PostgreSQL.
     */
    const accountUpdateResult =
      await client.query(
        `
        UPDATE payment_accounts
        SET
          balance = balance - $1,
          updated_at = NOW()
        WHERE id = $2
          AND balance >= $1
        RETURNING
          id,
          balance
        `,
        [
          amount,
          account.id
        ]
      );

    if (accountUpdateResult.rowCount !== 1) {
      throw new Error(
        "Payment account balance could not be updated."
      );
    }

    const updatedAccount =
      accountUpdateResult.rows[0];

    const accountBalanceAfter =
      Number(updatedAccount.balance);

    /*
     * ============================================================
     * 13. Approve withdrawal
     * ============================================================
     *
     * The WHERE conditions provide another layer of protection.
     */
    const updateResult =
      await client.query(
        `
        UPDATE withdrawals
        SET
          payment_account_id = $1,
          approved_by_id = $2,
          rejected_by_id = NULL,
          status = 'approved',
          rejection_reason = NULL,
          claimed_by_id = NULL,
          claimed_at = NULL,
          processed_at = NOW(),
          updated_at = NOW()
        WHERE id = $3
          AND status = 'processing'
          AND claimed_by_id = $2
          AND claimed_at IS NOT NULL
          AND claimed_at >= NOW() - INTERVAL '5 minutes'
        RETURNING *
        `,
        [
          account.id,
          admin.id,
          withdrawalIdNum
        ]
      );

    /*
     * If this fails, throw.
     *
     * Because everything is inside the same DB transaction,
     * the payment-account deduction will also be rolled back.
     */
    if (updateResult.rowCount !== 1) {
      throw new Error(
        "Withdrawal could not be approved. The claim may have expired or changed."
      );
    }

    const approvedWithdrawal =
      updateResult.rows[0];

    /*
     * ============================================================
     * 14. Commit
     * ============================================================
     *
     * At this point:
     *
     *   withdrawal       = approved
     *   payment account  = amount deducted
     *   user funds       = already reserved
     *
     * All three changes are committed together.
     */
    await client.query("COMMIT");

	/*
	 * Read the user's current wallet balance.
	 */
	const balanceResult = await pool.query(
	  `
	  SELECT
	    main_balance,
	    play_balance,
	    total_balance
	  FROM user_wallet_balances
	  WHERE user_id = $1
	  `,
	  [withdrawal.user_id]
	);
	
	if (balanceResult.rowCount !== 1) {
	  throw new Error(
	    "User wallet balance record not found."
	  );
	}
	
	const balances = balanceResult.rows[0];
	
	const mainBalance =
	  Number(balances.main_balance);
	
	const playBalance =
	  Number(balances.play_balance);
	
	const totalBalance =
	  Number(balances.total_balance);

    /*
     * ============================================================
     * 15. Return result
     * ============================================================
     */
    return {
      success: true,

      withdrawal_id:
        approvedWithdrawal.id,

      user_id:
        withdrawal.user_id,

      telegram_id:
        withdrawal.telegram_id,

      user_name:
        withdrawal.name,

      amount,

      account_number:
        withdrawal.account_number,

      account_name:
        withdrawal.account_name,

      payment_method_id:
        withdrawal.payment_method_id,

      payment_account_id:
        account.id,

      payment_account_number:
        account.account_number,

      payment_account_name:
        account.account_name,

      payment_account_balance_before:
        accountBalance,

      payment_account_balance_after:
        accountBalanceAfter,

      transaction_id:
        withdrawal.transaction_id,

      withdrawal:
        approvedWithdrawal,
	  mainBalance:
		mainBalance,  
	  playBalance:
		playBalance,
	  totalBalance:
		totalBalance		
    };

  } catch (err) {
    /*
     * ============================================================
     * ROLLBACK
     * ============================================================
     *
     * This is extremely important.
     *
     * If payment_account.balance was deducted but the withdrawal
     * UPDATE failed, ROLLBACK restores the payment account.
     */
    await safeRollback(client);

    console.error(
      "approveWithdrawal error:",
      err
    );

    return {
      success: false,
      message:
        err?.message ||
        "Withdrawal approval failed."
    };

  } finally {
    client.release();
  }
},


async rejectWithdrawal(
  withdrawalId,
  adminTelegramId,
  reason
) {
  const withdrawalIdNum =
    toPositiveInteger(
      withdrawalId,
      "withdrawalId"
    );

  const cleanReason =
    String(
      reason || "Rejected by admin"
    )
      .trim()
      .slice(0, 100);

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    /*
     * ============================================================
     * 1. Verify admin
     * ============================================================
     */
    const adminResult = await client.query(
      `
      SELECT
        id,
        telegram_id,
        name
      FROM users
      WHERE telegram_id = $1
        AND is_admin = TRUE
        AND is_active = TRUE
        AND is_blocked = FALSE
      LIMIT 1
      `,
      [adminTelegramId]
    );

    if (adminResult.rowCount !== 1) {
      throw new Error(
        "Admin account not found."
      );
    }

    const admin =
      adminResult.rows[0];

    /*
     * ============================================================
     * 2. Lock the withdrawal
     * ============================================================
     *
     * We lock ONLY the withdrawal row.
     *
     * The user's wallet does not need to be independently locked
     * here because refund_withdrawal() is responsible for the
     * wallet/ledger operation.
     */
    const withdrawalResult =
      await client.query(
        `
        SELECT
          w.*,
          u.telegram_id,
          u.name
        FROM withdrawals w
        JOIN users u
          ON u.id = w.user_id
        WHERE w.id = $1
        FOR UPDATE OF w
        `,
        [withdrawalIdNum]
      );

    if (withdrawalResult.rowCount !== 1) {
      throw new Error(
        "Withdrawal request not found."
      );
    }

    const withdrawal =
      withdrawalResult.rows[0];

    /*
     * ============================================================
     * 3. Verify withdrawal state
     * ============================================================
     *
     * Only a withdrawal currently being processed can be rejected.
     */
    if (withdrawal.status !== "processing") {
      throw new Error(
        `Withdrawal is not being processed. Current status: ${withdrawal.status}`
      );
    }

    /*
     * ============================================================
     * 4. Verify admin owns the claim
     * ============================================================
     */
    if (
      Number(withdrawal.claimed_by_id) !==
      Number(admin.id)
    ) {
      throw new Error(
        "This withdrawal is assigned to another admin."
      );
    }

    /*
     * ============================================================
     * 5. Validate claim timestamp
     * ============================================================
     */
    const claimedAt =
      withdrawal.claimed_at
        ? new Date(withdrawal.claimed_at)
        : null;

    if (
      !claimedAt ||
      Number.isNaN(claimedAt.getTime())
    ) {
      throw new Error(
        "This withdrawal has an invalid claim timestamp."
      );
    }

    const CLAIM_TIMEOUT_MS =
      5 * 60 * 1000;

    const claimAge =
      Date.now() -
      claimedAt.getTime();

    if (claimAge > CLAIM_TIMEOUT_MS) {
      throw new Error(
        "This withdrawal claim has expired. Please claim it again."
      );
    }

    /*
     * ============================================================
     * 6. Validate withdrawal transaction
     * ============================================================
     *
     * createWithdrawal() should have already created and linked
     * the original withdrawal reservation transaction.
     */
    if (!withdrawal.transaction_id) {
      throw new Error(
        "Withdrawal has no financial transaction to refund."
      );
    }

    /*
     * ============================================================
     * 7. Validate original financial transaction
     * ============================================================
     */
    const transactionResult =
      await client.query(
        `
        SELECT
          id,
          type,
          status
        FROM financial_transactions
        WHERE id = $1
        FOR UPDATE
        `,
        [withdrawal.transaction_id]
      );

    if (transactionResult.rowCount !== 1) {
      throw new Error(
        "Original withdrawal transaction not found."
      );
    }

    const originalTransaction =
      transactionResult.rows[0];

    if (
      originalTransaction.type !==
      "withdrawal"
    ) {
      throw new Error(
        "Original transaction is not a withdrawal transaction."
      );
    }

    if (
      originalTransaction.status !==
      "completed"
    ) {
      throw new Error(
        "Original withdrawal transaction is not completed."
      );
    }

    /*
     * ============================================================
     * 8. Refund the withdrawal
     * ============================================================
     *
     * refund_withdrawal() should atomically:
     *
     *   - lock the user's appropriate wallet row
     *   - verify the original withdrawal transaction
     *   - prevent duplicate refunds
     *   - restore the user's wallet balance
     *   - create the refund ledger transaction
     *   - return the refund transaction ID
     *
     * The idempotency key is unique per withdrawal.
     */
    const refundResult =
      await client.query(
        `
        SELECT refund_withdrawal(
          $1,
          $2,
          $3,
          $4,
          $5
        ) AS transaction_id
        `,
        [
          withdrawal.user_id,
          withdrawal.id,
          withdrawal.transaction_id,
          `withdrawal:refund:${withdrawal.id}`,
          `Withdrawal #${withdrawal.id} rejected`
        ]
      );

    const refundTransactionId =
      refundResult.rows[0]?.transaction_id;

    if (!refundTransactionId) {
      throw new Error(
        "Could not create withdrawal refund transaction."
      );
    }

    /*
     * ============================================================
     * 9. Validate refund transaction
     * ============================================================
     */
    const refundTransactionResult =
      await client.query(
        `
        SELECT
          id,
          type,
          status
        FROM financial_transactions
        WHERE id = $1
        FOR UPDATE
        `,
        [refundTransactionId]
      );

    if (refundTransactionResult.rowCount !== 1) {
      throw new Error(
        "Refund transaction was not found."
      );
    }

    const refundTransaction =
      refundTransactionResult.rows[0];

    if (
      refundTransaction.status !==
      "completed"
    ) {
      throw new Error(
        "Refund transaction was not completed."
      );
    }

    /*
     * ============================================================
     * 10. Reject the withdrawal
     * ============================================================
     *
     * The claim is cleared because the withdrawal is no longer
     * being processed.
     *
     * The database also verifies the 5-minute lease here.
     */
    const updateResult =
      await client.query(
        `
        UPDATE withdrawals
        SET
          rejected_by_id = $1,
          approved_by_id = NULL,
          status = 'rejected',
          rejection_reason = $2,
          claimed_by_id = NULL,
          claimed_at = NULL,
          processed_at = NOW(),
          updated_at = NOW()
        WHERE id = $3
          AND status = 'processing'
          AND claimed_by_id = $1
          AND claimed_at IS NOT NULL
          AND claimed_at >= NOW() - INTERVAL '5 minutes'
        RETURNING *
        `,
        [
          admin.id,
          cleanReason,
          withdrawalIdNum
        ]
      );

    if (updateResult.rowCount !== 1) {
      throw new Error(
        "Withdrawal could not be rejected. The claim may have expired or changed."
      );
    }

    const rejectedWithdrawal =
      updateResult.rows[0];

    /*
     * ============================================================
     * 11. Read the user's current wallet balances
     * ============================================================
     *
     * refund_withdrawal() has already restored the user's funds.
     *
     * We now read the resulting balances.
     */
    const walletResult =
      await client.query(
        `
        SELECT
          main_balance,
          play_balance,
          total_balance
        FROM user_wallet_balances
        WHERE user_id = $1
        `,
        [withdrawal.user_id]
      );

    if (walletResult.rowCount !== 1) {
      throw new Error(
        "User wallet balance record not found."
      );
    }

    const walletBalances =
      walletResult.rows[0];

    /*
     * ============================================================
     * 12. Commit
     * ============================================================
     *
     * Everything succeeds or everything rolls back:
     *
     *   - refund
     *   - wallet balance
     *   - refund ledger transaction
     *   - withdrawal rejection
     */
    await client.query("COMMIT");

    /*
     * ============================================================
     * 13. Return result
     * ============================================================
     */
    return {
      success: true,

      withdrawal_id:
        rejectedWithdrawal.id,

      telegram_id:
        withdrawal.telegram_id,

      user_id:
        withdrawal.user_id,

      user_name:
        withdrawal.name,

      amount:
        Number(withdrawal.amount),

      rejection_reason:
        cleanReason,

      /*
       * Original reservation transaction.
       */
      transaction_id:
        withdrawal.transaction_id,

      /*
       * New refund transaction.
       */
      refund_transaction_id:
        refundTransactionId,

      /*
       * Current user wallet balances after refund.
       */
      main_balance:
        Number(
          walletBalances.main_balance || 0
        ),

      play_balance:
        Number(
          walletBalances.play_balance || 0
        ),

      total_balance:
        Number(
          walletBalances.total_balance || 0
        ),

      /*
       * Kept for compatibility with your existing API.
       */
      balance_after:
        Number(
          walletBalances.total_balance || 0
        ),

      withdrawal:
        rejectedWithdrawal
    };

  } catch (err) {
    /*
     * ============================================================
     * ROLLBACK
     * ============================================================
     *
     * If the refund succeeds but anything afterward fails,
     * the refund itself is rolled back too.
     */
    await safeRollback(client);

    console.error(
      "rejectWithdrawal error:",
      err
    );

    return {
      success: false,
      message:
        err?.message ||
        "Withdrawal rejection failed."
    };

  } finally {
    client.release();
  }
},
  
  // ============================================================
// BROADCAST DRAFTS
// ============================================================

async createBroadcastDraft(adminId) {
  await pool.query(
    `
    INSERT INTO broadcast_drafts (
      admin_id,
      image_url,
      message,
      button_title,
      include_image,
      include_text,
      include_button,
      status
    )
    VALUES (
      $1,
      NULL,
      NULL,
      NULL,
      FALSE,
      FALSE,
      FALSE,
      'selecting_content'
    )
    ON CONFLICT (admin_id)
    DO UPDATE SET
      image_url = NULL,
      message = NULL,
      message_am = NULL,
      button_title = NULL,
      include_image = FALSE,
      include_text = FALSE,
      include_button = FALSE,
      status = 'selecting_content',
      created_at = NOW()
    `,
    [adminId]
  );
},

async getBroadcastDraft(adminId) {
  const { rows } = await pool.query(
    `
    SELECT *
    FROM broadcast_drafts
    WHERE admin_id = $1
    LIMIT 1
    `,
    [adminId]
  );

  return rows[0] || null;
},

async updateBroadcastOptions(
  adminId,
  includeImage,
  includeText,
  includeButton
) {
  await pool.query(
    `
    UPDATE broadcast_drafts
    SET
      include_image = $2,
      include_text = $3,
      include_button = $4,
      status = 'building'
    WHERE admin_id = $1
    `,
    [
      adminId,
      Boolean(includeImage),
      Boolean(includeText),
      Boolean(includeButton)
    ]
  );
},

async updateBroadcastImage(adminId, imageUrl) {
  await pool.query(
    `
    UPDATE broadcast_drafts
    SET image_url = $2
    WHERE admin_id = $1
    `,
    [
      adminId,
      imageUrl
    ]
  );
},

async updateBroadcastMessage(adminId, message) {
  await pool.query(
    `
    UPDATE broadcast_drafts
    SET message = $2
    WHERE admin_id = $1
    `,
    [
      adminId,
      message
    ]
  );
},

// Amharic version of the broadcast text. '' = the admin skipped it (those users get the English text).
async updateBroadcastMessageAm(adminId, message) {
  await pool.query(
    `UPDATE broadcast_drafts SET message_am = $2 WHERE admin_id = $1`,
    [adminId, message]
  );
},

async updateBroadcastButtonTitle(adminId, buttonTitle) {
  await pool.query(
    `
    UPDATE broadcast_drafts
    SET button_title = $2
    WHERE admin_id = $1
    `,
    [
      adminId,
      buttonTitle
    ]
  );
},

async updateBroadcastStatus(adminId, status) {
  await pool.query(
    `
    UPDATE broadcast_drafts
    SET status = $2
    WHERE admin_id = $1
    `,
    [
      adminId,
      status
    ]
  );
},

async deleteBroadcastDraft(adminId) {
  await pool.query(
    `
    DELETE FROM broadcast_drafts
    WHERE admin_id = $1
    `,
    [adminId]
  );
},

async getAllActiveUsers() {
  const { rows } = await pool.query(
    `
    SELECT telegram_id, language
    FROM users
    WHERE is_active = TRUE
      AND is_blocked = FALSE
    `
  );

  return rows;
},

  // ============================================================
  // PAYMENT TYPES / METHODS / ACCOUNTS
  // ============================================================

  async getPaymentMethodTypes() {

    const { rows } =
      await pool.query(
        `
        SELECT
          pt.id,
          pt.name,
          pt.amharic_name,
          pt.emoji,
          pt.maximum_balance,
          pt."order",
          pt.is_active

        FROM payment_types pt

        WHERE pt.is_active = TRUE

          AND EXISTS (
            SELECT 1
            FROM payment_methods pm
            WHERE pm.type_id = pt.id
              AND pm.is_active = TRUE
          )

        ORDER BY
          pt."order" NULLS LAST,
          pt.id
        `
      );

    return rows;
  },

    async getPaymentMethodTypesById(paymentTypeId) {

    const { rows } =
      await pool.query(
        `
        SELECT
          pt.id,          
          pt.name,
          pt.amharic_name,
          pt.emoji,
          pt.maximum_balance,
          pt."order",
          pt.is_active

        FROM payment_types pt

        WHERE pt.is_active = TRUE
              AND pt.id = $1

          AND EXISTS (
            SELECT 1
            FROM payment_methods pm
            WHERE pm.type_id = pt.id
              AND pm.is_active = TRUE
          )

        ORDER BY
          pt."order" NULLS LAST,
          pt.id
        `,
        [paymentTypeId]
      );

    return rows[0] || null;
  },

  async getPaymentMethods() {

    const { rows } =
      await pool.query(
        `
        SELECT
          pm.id,
          pm.type_id,
          pm.name,
          pm.amharic_name,
          pm.emoji,

          pt.name
            AS type_name,

          pt.amharic_name
            AS am_type_name,

          pt.emoji
            AS type_emoji

        FROM payment_methods pm

        JOIN payment_types pt
          ON pt.id = pm.type_id

        WHERE pm.is_active = TRUE
          AND pt.is_active = TRUE

        ORDER BY
          pm."order",
          pm.id
        `
      );

    return rows;
  },

  async getPaymentMethodById(
    pmId
  ) {

    const { rows } =
      await pool.query(
        `
        SELECT
          pm.id,
          pm.type_id,
          pm.name,
          pm.amharic_name,
          pm.emoji,

          pt.name
            AS type_name,

          pt.amharic_name
            AS am_type_name,

          pt.emoji
            AS type_emoji,

          pt.maximum_balance

        FROM payment_methods pm

        JOIN payment_types pt
          ON pt.id = pm.type_id

        WHERE pm.id = $1
          AND pm.is_active = TRUE
          AND pt.is_active = TRUE

        LIMIT 1
        `,
        [pmId]
      );

    return rows[0] || null;
  },

  async getPaymentAccount(
    paymentMethodId
  ) {

    const { rows } =
      await pool.query(
        `
        SELECT
          pa.*,

          pm.name
            AS pm_name,

          pm.amharic_name
            AS pm_amharic_name,

          pm.emoji
            AS pm_emoji,

          pt.name
            AS pt_name,

          pt.amharic_name
            AS pt_amharic_name,

          pt.emoji
            AS pt_emoji,

          pt.maximum_balance

        FROM payment_accounts pa

        JOIN payment_methods pm
          ON pm.id =
             pa.payment_method_id

        JOIN payment_types pt
          ON pt.id =
             pm.type_id

        WHERE pa.payment_method_id = $1
          AND pa.is_active = TRUE
          AND pa.is_removed = FALSE
          AND pm.is_active = TRUE
          AND pt.is_active = TRUE
          AND (
            pt.maximum_balance IS NULL
            OR pa.balance <
               pt.maximum_balance
          )

        ORDER BY
          pa.balance ASC,
          pa.id ASC

        LIMIT 1
        `,
        [paymentMethodId]
      );

    return rows[0] || null;
  },

  async getPaymentAccountsByMethod(
    paymentMethodId
  ) {

    const { rows } =
      await pool.query(
        `
        SELECT
          pa.id,
          pa.payment_method_id,
          pa.account_number,
          pa.account_name,
          pa.balance,
          pa.is_active,
          pa.is_removed,

          pm.name
            AS pm_name,

          pm.amharic_name
            AS pm_amharic_name,

          pm.emoji
            AS pm_emoji,

          pt.name
            AS pt_name,

          pt.amharic_name
            AS pt_amharic_name,

          pt.emoji
            AS pt_emoji

        FROM payment_accounts pa

        JOIN payment_methods pm
          ON pm.id =
             pa.payment_method_id

        JOIN payment_types pt
          ON pt.id =
             pm.type_id

        WHERE pa.payment_method_id = $1
          AND pa.is_active = TRUE
          AND pa.is_removed = FALSE
          AND pm.is_active = TRUE
          AND pt.is_active = TRUE

        ORDER BY
          pa.account_number ASC,
          pa.id ASC
        `,
        [paymentMethodId]
      );

    return rows;
  },

  async getPaymentAccountById(
    paymentAccountId
  ) {

    const { rows } =
      await pool.query(
        `
        SELECT
          pa.id,
          pa.payment_method_id,
          pa.account_number,
          pa.account_name,
          pa.balance,
          pa.is_active,
          pa.is_removed,

          pm.name
            AS pm_name,

          pm.amharic_name
            AS pm_amharic_name,

          pm.emoji
            AS pm_emoji,

          pt.name
            AS pt_name,

          pt.amharic_name
            AS pt_amharic_name,

          pt.emoji
            AS pt_emoji

        FROM payment_accounts pa

        JOIN payment_methods pm
          ON pm.id =
             pa.payment_method_id

        JOIN payment_types pt
          ON pt.id =
             pm.type_id

        WHERE pa.id = $1
          AND pa.is_active = TRUE
          AND pa.is_removed = FALSE
          AND pm.is_active = TRUE
          AND pt.is_active = TRUE

        LIMIT 1
        `,
        [paymentAccountId]
      );

    return rows[0] || null;
  },

  // ============================================================
// GET PAYMENT ACCOUNT BY ID — ADMIN
// Includes inactive and removed accounts.
// ============================================================

async getPaymentAccountByIdForAdmin(
  paymentAccountId
) {

  const id =
    Number(paymentAccountId);

  if (
    !Number.isInteger(id) ||
    id <= 0
  ) {
    return null;
  }

  const { rows } =
    await pool.query(
      `
      SELECT
        pa.id,
        pa.payment_method_id,
        pa.account_number,
        pa.account_name,
        pa.balance,
        pa.is_active,
        pa.is_removed,

        pm.name
          AS pm_name,

        pm.amharic_name
          AS pm_amharic_name,

        pm.emoji
          AS pm_emoji,

        pt.name
          AS pt_name,

        pt.amharic_name
          AS pt_amharic_name,

        pt.emoji
          AS pt_emoji

      FROM payment_accounts pa

      JOIN payment_methods pm
        ON pm.id =
           pa.payment_method_id

      JOIN payment_types pt
        ON pt.id =
           pm.type_id

      WHERE pa.id = $1

      LIMIT 1
      `,
      [id]
    );

  return rows[0] || null;
},
  // ============================================================
// DELETE / UNDELETE PAYMENT ACCOUNT
// Soft delete using is_removed.
// ============================================================

async setPaymentAccountRemoved(
  paymentAccountId,
  isRemoved
) {

  const id =
    Number(paymentAccountId);

  if (
    !Number.isInteger(id) ||
    id <= 0
  ) {
    return null;
  }

  const { rows } =
    await pool.query(
      `
      UPDATE payment_accounts

      SET
        is_removed = $1

      WHERE id = $2

      RETURNING
        id,
        payment_method_id,
        account_number,
        account_name,
        balance,
        is_active,
        is_removed
      `,
      [
        Boolean(isRemoved),
        id
      ]
    );

  return rows[0] || null;
},
  // ============================================================
// UPDATE PAYMENT ACCOUNT
// ============================================================

async updatePaymentAccount(
  paymentAccountId,
  accountName,
  accountNumber,
  balance
) {

  const id =
    Number(paymentAccountId);

  if (
    !Number.isInteger(id) ||
    id <= 0
  ) {
    return null;
  }

  const name =
    String(
      accountName ?? ""
    ).trim();

  const number =
    String(
      accountNumber ?? ""
    ).trim();

  const numericBalance =
    Number(balance);

  if (!name || name.length > 100) {
    throw new Error(
      "Invalid account name."
    );
  }

  if (!number || number.length > 100) {
    throw new Error(
      "Invalid account number."
    );
  }

  if (
    !Number.isFinite(numericBalance) ||
    numericBalance < 0
  ) {
    throw new Error(
      "Invalid account balance."
    );
  }

  const { rows } =
    await pool.query(
      `
      UPDATE payment_accounts

      SET
        account_name = $1,
        account_number = $2,
        balance = $3

      WHERE id = $4

      RETURNING
        id,
        payment_method_id,
        account_number,
        account_name,
        balance,
        is_active,
        is_removed
      `,
      [
        name,
        number,
        numericBalance,
        id
      ]
    );

  return rows[0] || null;
},

  // ============================================================
// PAYMENT ACCOUNTS — ADMIN LIST
// Includes removed accounts so admin can undelete them.
// ============================================================

async getAllPaymentAccountsForAdmin() {

  const { rows } =
    await pool.query(
      `
      SELECT
        pa.id,
        pa.payment_method_id,
        pa.account_number,
        pa.account_name,
        pa.balance,
        pa.is_active,
        pa.is_removed,

        pm.name
          AS pm_name,

        pm.amharic_name
          AS pm_amharic_name,

        pm.emoji
          AS pm_emoji,

        pt.name
          AS pt_name,

        pt.amharic_name
          AS pt_amharic_name,

        pt.emoji
          AS pt_emoji

      FROM payment_accounts pa

      JOIN payment_methods pm
        ON pm.id =
           pa.payment_method_id

      JOIN payment_types pt
        ON pt.id =
           pm.type_id

      WHERE pm.is_active = TRUE
        AND pt.is_active = TRUE
        AND pa.is_removed = FALSE

      ORDER BY
        pm."order" ASC,
        pa.id ASC
      `
    );

  return rows;
},

  // Removed accounts are hidden from the admin list.
  // They can only be found again by searching their number.
  async countRemovedPaymentAccounts() {
    const { rows } = await pool.query(
      "SELECT COUNT(*)::int AS n FROM payment_accounts WHERE is_removed = TRUE"
    );
    return rows[0]?.n || 0;
  },

  async searchRemovedPaymentAccounts(numberText, limit = 5) {
    let d = String(numberText || "").replace(/\D/g, "");
    if (d.length < 4) return null; // too short to search safely
    if (d.length > 9) d = d.slice(-9); // phone numbers: ignore 0 / 251 prefix differences
    const { rows } = await pool.query(
      `
      SELECT pa.id, pa.account_number, pa.account_name, pa.balance, pa.is_active,
             pm.name AS pm_name, pm.amharic_name AS pm_amharic_name, pm.emoji AS pm_emoji
      FROM payment_accounts pa
      LEFT JOIN payment_methods pm ON pm.id = pa.payment_method_id
      WHERE pa.is_removed = TRUE
        AND regexp_replace(pa.account_number, '\\D', '', 'g') LIKE '%' || $1 || '%'
      ORDER BY pa.id DESC
      LIMIT $2
      `,
      [d, Math.max(1, Math.min(10, Number(limit) || 5))]
    );
    return rows;
  },

  async setPaymentAccountActive(
    paymentAccountId,
    isActive
  ) {

    const id =
      Number(paymentAccountId);

    if (
      !Number.isInteger(id) ||
      id <= 0
    ) {
      return null;
    }

    const { rows } =
      await pool.query(
        `
        UPDATE payment_accounts

        SET
          is_active = $1

        WHERE id = $2
          AND is_removed = FALSE

        RETURNING
          id,
          payment_method_id,
          account_number,
          account_name,
          balance,
          is_active,
          is_removed
        `,
        [
          Boolean(isActive),
          id
        ]
      );

    return rows[0] || null;
  },

  async createPaymentAccount(
    paymentMethodId,
    accountName,
    accountNumber,
    initialBalance = 0
  ) {

    const startBalance = Number(initialBalance ?? 0);

    if (!Number.isFinite(startBalance) || startBalance < 0) {
      return { success: false, message: "Invalid initial balance." };
    }

    const methodId =
      toPositiveInteger(
        paymentMethodId,
        "paymentMethodId"
      );

    const name =
      String(
        accountName ?? ""
      ).trim();

    const number =
      String(
        accountNumber ?? ""
      ).trim();

    if (
      !name ||
      name.length > 100
    ) {

      return {
        success: false,
        message:
          "Invalid account name."
      };
    }

    if (
      !number ||
      number.length > 100
    ) {

      return {
        success: false,
        message:
          "Invalid account number."
      };
    }

    const client =
      await pool.connect();

    try {

      await client.query(
        "BEGIN"
      );

      const method =
        await client.query(
          `
          SELECT
            pm.id,
            pt.name
              AS type_name,
            pt.amharic_name
              AS type_amharic_name

          FROM payment_methods pm

          JOIN payment_types pt
            ON pt.id =
               pm.type_id

          WHERE pm.id = $1
            AND pm.is_active = TRUE
            AND pt.is_active = TRUE

          FOR SHARE
          `,
          [methodId]
        );

      if (
        !method.rows.length
      ) {

        await client.query(
          "ROLLBACK"
        );

        return {
          success: false,
          message:
            "Payment method not found or inactive."
        };
      }

      const removedDuplicate =
        await client.query(
          `
          SELECT id
          FROM payment_accounts
          WHERE payment_method_id = $1
            AND account_number = $2
            AND is_removed = TRUE
          LIMIT 1
          `,
          [methodId, number]
        );

      if (removedDuplicate.rows.length) {
        await client.query("ROLLBACK");
        return {
          success: false,
          message:
            "A removed account with this number already exists. " +
            "Use 'Restore a removed account' in Payment Accounts to bring it back."
        };
      }

      const duplicate =
        await client.query(
          `
          SELECT id
          FROM payment_accounts
          WHERE payment_method_id = $1
            AND account_number = $2
            AND is_removed = FALSE
          LIMIT 1
          `,
          [
            methodId,
            number
          ]
        );

      if (
        duplicate.rows.length
      ) {

        await client.query(
          "ROLLBACK"
        );

        return {
          success: false,
          message:
            "This payment account already exists."
        };
      }

      const inserted =
        await client.query(
          `
          INSERT INTO payment_accounts (
            payment_method_id,
            account_name,
            account_number,
            balance,
            is_active,
            is_removed
          )
          VALUES (
            $1,
            $2,
            $3,
            $4,
            TRUE,
            FALSE
          )
          RETURNING id
          `,
          [
            methodId,
            name,
            number,
            startBalance
          ]
        );

      const full =
        await client.query(
          `
          SELECT
            pa.*,
            pm.name AS pm_name,
            pm.amharic_name AS pm_amharic_name,
            pm.emoji AS pm_emoji,
            pt.name AS pt_name,
            pt.amharic_name AS pt_amharic_name,
            pt.emoji AS pt_emoji
          FROM payment_accounts pa
          JOIN payment_methods pm ON pm.id = pa.payment_method_id
          JOIN payment_types pt ON pt.id = pm.type_id
          WHERE pa.id = $1
          `,
          [inserted.rows[0].id]
        );

      await client.query(
        "COMMIT"
      );

      return {
        success: true,
        account:
          full.rows[0]
      };

    } catch (err) {

      await safeRollback(
        client
      );

      console.error(
        "createPaymentAccount error:",
        err
      );

      return {
        success: false,
        message:
          err.message ||
          "Could not create payment account."
      };

    } finally {

      client.release();

    }
  },

  // ============================================================
  // DEPOSITS
  // ============================================================

  /*
   * IMPORTANT:
   * Keep this function name because the current bot.js
   * calls approveDeposit().
   */

async approveDeposit(receipt, telegramId) {
    const client = await pool.connect();
	let awardedBonuses = [];

    try {
        // ------------------------------------------------------------
        // 1. Validate request input
        // ------------------------------------------------------------

        const parsedTelegramId = Number(telegramId);
		

        if (
            !Number.isSafeInteger(parsedTelegramId) ||
            parsedTelegramId <= 0
        ) {
            throw new Error("Invalid Telegram user ID.");
        }

        const receiptNo = String(receipt?.receiptNo ?? "").trim();

        if (!receiptNo) {
            throw new Error("Receipt number is required.");
        }

        if (receiptNo.length > 100) {
            throw new Error("Receipt number is too long.");
        }

        const amount = toPositiveAmount(
            amountFromReceipt(receipt)
        );

        if (!amount || amount <= 0) {
            throw new Error("Invalid deposit amount.");
        }

        const creditedAccount = String(
            receipt?.creditedPartyAccountNo ?? ""
        ).replace(/\D/g, "");

        if (creditedAccount.length < 4) {
            throw new Error("Invalid credited account number.");
        }

        const creditedName = String(
            receipt?.creditedPartyName ?? ""
        ).trim();

        if (!creditedName) {
            throw new Error("Credited account name is required.");
        }

        const payerName = String(
            receipt?.payerName ?? ""
        ).trim();

        if (!payerName) {
            throw new Error("Payer name is required.");
        }

        const payerAccount = String(
            receipt?.payerTelebirrNo ?? ""
        ).replace(/\D/g, "");

        if (
            payerAccount.length < 4 ||
            payerAccount.length > 20
        ) {
            throw new Error("Invalid payer account number.");
        }

        const creditedAccountLast4 =
            creditedAccount.slice(-4);

        // ------------------------------------------------------------
        // 2. Begin transaction
        // ------------------------------------------------------------

        await client.query("BEGIN");

        // ------------------------------------------------------------
        // 3. Lock the user
        // ------------------------------------------------------------

        const userResult = await client.query(
            `
            SELECT
                id,
                telegram_id,
                name,
                is_active,
                is_blocked
            FROM users
            WHERE telegram_id = $1
            FOR UPDATE
            `,
            [parsedTelegramId]
        );

        if (userResult.rowCount !== 1) {
            throw new Error("User not found.");
        }

        const user = userResult.rows[0];

        if (!user.is_active) {
            throw new Error("User account is inactive.");
        }

        if (user.is_blocked) {
            throw new Error("User is blocked.");
        }

        // admin restriction (this user, or deposits paused for everyone).
        // Thrown before the receipt is saved, so the receipt number is NOT used up
        // and the user can send it again once the restriction is lifted.
        await assertFinancialAllowed(client, user.id, "deposit");

        // ------------------------------------------------------------
        // 4. Protect against duplicate receipt
        //
        // The UNIQUE index is the final protection.
        // This check simply gives a cleaner error.
        // ------------------------------------------------------------

        const duplicateResult = await client.query(
            `
            SELECT
                id,
                status,
                transaction_id
            FROM deposits
            WHERE reference = $1
            LIMIT 1
            FOR UPDATE
            `,
            [receiptNo]
        );

        if (duplicateResult.rowCount > 0) {
            throw new Error(
                `Receipt ${receiptNo} has already been processed.`
            );
        }

        // ------------------------------------------------------------
        // 5. Find the payment account from the receipt
        // ------------------------------------------------------------

        const paymentAccountResult = await client.query(
            `
            SELECT
                pa.id,
                pa.payment_method_id,
                pa.account_name,
                pa.account_number,
                pa.balance,
                pa.is_active,
                pa.is_removed,

                pm.name AS payment_method_name,
                pm.is_active AS payment_method_active

            FROM payment_accounts pa

            JOIN payment_methods pm
                ON pm.id = pa.payment_method_id

            WHERE pa.is_active = TRUE
              AND pa.is_removed = FALSE
              AND pm.is_active = TRUE
              AND RIGHT(
                    REGEXP_REPLACE(pa.account_number, '\\D', '', 'g'),
                    4
                  ) = $1

            FOR UPDATE OF pa
            `,
            [creditedAccountLast4]
        );

        if (paymentAccountResult.rowCount === 0) {
            throw new Error(
                "No active payment account matches the credited account."
            );
        }

        // ------------------------------------------------------------
        // 6. Match the credited account name
        //
        // There may theoretically be multiple accounts with the
        // same last 4 digits, so the account name must disambiguate.
        // ------------------------------------------------------------

        const normalizedCreditedName =
            creditedName.replace(/\s+/g, " ").trim().toLowerCase();

        const matchingAccounts =
            paymentAccountResult.rows.filter((account) => {
                const normalizedAccountName =
                    String(account.account_name ?? "")
                        .replace(/\s+/g, " ")
                        .trim()
                        .toLowerCase();

                return normalizedAccountName === normalizedCreditedName;
            });

        if (matchingAccounts.length === 0) {
            throw new Error(
                "The credited account name does not match any active payment account."
            );
        }

        if (matchingAccounts.length > 1) {
            throw new Error(
                "Multiple payment accounts match this receipt. Deposit cannot be safely processed."
            );
        }

        const paymentAccount = matchingAccounts[0];

        // ------------------------------------------------------------
        // 7. Ask PostgreSQL for the applicable deposit rule
        //
        // get_active_deposit_rule() checks:
        //   - active status
        //   - start/end dates
        //   - payment method
        //   - payment account
        //   - minimum amount
        //   - maximum amount
        //
        // It also applies the database's priority ordering.
        // ------------------------------------------------------------

        const ruleResult = await client.query(
            `
            SELECT *
            FROM get_active_deposit_rule(
                $1,
                $2,
                $3
            )
            `,
            [
                paymentAccount.payment_method_id,
                paymentAccount.id,
                amount
            ]
        );

        if (ruleResult.rowCount !== 1) {
            throw new Error(
                "No active deposit rule allows this deposit."
            );
        }

        const rule = ruleResult.rows[0];

        if (!rule.id) {
            throw new Error(
                "No valid deposit rule was found for this deposit."
            );
        }

        // ------------------------------------------------------------
        // 8. Save the deposit as pending first
        //
        // rule_id is stored so we know exactly which rule authorized
        // this deposit.
        // ------------------------------------------------------------

        const depositResult = await client.query(
            `
            INSERT INTO deposits (
                user_id,
                payment_account_id,
                deposit_method_id,
                depositor_name,
                depositor_account,
                amount,
                reference,
                rule_id,
                status,
                created_at,
                updated_at
            )
            VALUES (
                $1,
                $2,
                $3,
                $4,
                $5,
                $6,
                $7,
                $8,
                'pending',
                NOW(),
                NOW()
            )
            RETURNING
                id,
                user_id,
                payment_account_id,
                deposit_method_id,
                depositor_name,
                depositor_account,
                amount,
                reference,
                rule_id,
                status,
                created_at
            `,
            [
                user.id,
                paymentAccount.id,
                // This column is the deposit_method_id, while
                // get_active_deposit_rule uses payment_method_id.
                paymentAccount.payment_method_id,
                payerName,
                payerAccount,
                amount,
                receiptNo,
                rule.id
            ]
        );

        if (depositResult.rowCount !== 1) {
            throw new Error("Failed to create deposit record.");
        }

        const deposit = depositResult.rows[0];

        // ------------------------------------------------------------
        // 9-15. Credit the deposit (see creditPendingDepositTx)
        // ------------------------------------------------------------

        const credited = await creditPendingDepositTx(client, {
            userId: user.id,
            telegramId: parsedTelegramId,
            deposit,
            paymentAccountId: paymentAccount.id,
            amount,
            receiptNo,
            adminId: null
        });
        const { transactionId, transaction, updatedPaymentAccount, completedDepositResult, balances } = credited;
        awardedBonuses = credited.awardedBonuses;

		// ------------------------------------------------------------
		// 16. Commit everything atomically
		// ------------------------------------------------------------

        await client.query("COMMIT");

        return {
            success: true,
            message: "Deposit approved successfully.",

            deposit: {
                id: deposit.id,
                reference: deposit.reference,
                amount: Number(deposit.amount),
                status: completedDepositResult.rows[0].status,
                ruleId: completedDepositResult.rows[0].rule_id,
                approvedAt:
                    completedDepositResult.rows[0].approved_at
            },

            transaction: {
                id: transactionId,
                type: transaction.type,
                status: transaction.status
            },

            rule: {
                id: rule.id,
                code: rule.code,
                name: rule.name,
                minimumAmount:
                    rule.minimum_amount !== null
                        ? Number(rule.minimum_amount)
                        : null,
                maximumAmount:
                    rule.maximum_amount !== null
                        ? Number(rule.maximum_amount)
                        : null
            },

            paymentAccount: {
                id: paymentAccount.id,
                paymentMethodId:
                    paymentAccount.payment_method_id,
                paymentMethodName:
                    paymentAccount.payment_method_name,
                balance:
                    Number(updatedPaymentAccount.balance)
            },

            wallet: {
                mainBalance:
                    Number(balances.main_balance),
                playBalance:
                    Number(balances.play_balance),
                totalBalance:
                    Number(balances.total_balance)
            },
			bonuses: {
					    count: awardedBonuses.length,
					    awarded: awardedBonuses
					}
        };
    } catch (error) {
        await safeRollback(client);

        if (error?.code === "23505") {
            if (
                String(error.constraint ?? "")
                    .includes("deposits_reference_unique_idx")
            ) {
                throw new Error(
                    `Receipt ${String(
                        receipt?.receiptNo ?? ""
                    ).trim()} has already been processed.`
                );
            }

            throw error;
        }

        if (!parseFeatureDisabled(error)) console.error("approveDeposit failed:", error);

        throw error;
    } finally {
        client.release();
    }
},

  // ============================================================
  // APPROVAL MODES (automatic / manual) + PENDING DEPOSITS
  // ============================================================
  // payment_approval_modes holds one row per feature ('deposit', 'withdraw'). It is created on first use
  // (ensureApprovalSchema), so nothing has to be run by hand. Defaults keep today's behaviour:
  // deposit = auto (links.et check + credit), withdraw = manual (Pending, an admin approves).

  // { deposit: 'auto'|'manual', withdraw: 'auto'|'manual' }
  async getApprovalModes() {
    await ensureApprovalSchema();
    const { rows } = await pool.query(`SELECT feature, mode FROM payment_approval_modes`);
    const modes = { ...APPROVAL_MODE_DEFAULTS };
    for (const r of rows) if (r.feature in modes && APPROVAL_MODES.includes(r.mode)) modes[r.feature] = r.mode;
    return modes;
  },

  // main admin only. Returns { success, modes } or { success:false, message }
  async setApprovalMode(feature, mode, adminTelegramId) {
    if (!(feature in APPROVAL_MODE_DEFAULTS)) throw new Error("Invalid approval feature");
    if (!APPROVAL_MODES.includes(mode)) throw new Error("Invalid approval mode");
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `UPDATE payment_approval_modes m
          SET mode = $2, updated_by = a.id, updated_at = NOW()
         FROM users a
        WHERE m.feature = $1
          AND a.telegram_id = $3 AND a.is_admin = TRUE AND a.admin_role = 'main'
          AND a.is_active = TRUE AND a.is_blocked = FALSE
        RETURNING m.feature`,
      [feature, mode, adminTelegramId]
    );
    if (!rows.length) return { success: false, message: "Only a main admin can change approval modes." };
    return { success: true, modes: await module.exports.getApprovalModes() };
  },

  // telegram ids of the admins who handle Pending deposits (deposit admins + main admins)
  async getDepositApproverTelegramIds() {
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `SELECT telegram_id FROM users
        WHERE is_admin = TRUE AND admin_role IN ('main', 'deposit') AND is_active = TRUE AND is_blocked = FALSE`
    );
    return rows.map((r) => String(r.telegram_id));
  },

  // ---------- Admin alerts on/off ----------
  // { deposit: bool, withdrawal: bool, new_user: bool }   (OFF when not set, or when the setting cannot be read)
  async getAdminAlertSettings() {
    const out = { deposit: false, withdrawal: false, new_user: false };
    await ensureAdminAlertSchema();
    const { rows } = await pool.query(`SELECT key, enabled FROM admin_notification_settings`);
    for (const r of rows) if (r.key in out) out[r.key] = r.enabled === true;
    return out;
  },

  // main admin only (checked in the same statement). Returns the new settings.
  async setAdminAlertSetting(key, enabled, adminTelegramId) {
    if (!ADMIN_ALERT_KEYS.includes(key)) throw new Error("Unknown alert: " + key);
    await ensureAdminAlertSchema();
    const { rowCount } = await pool.query(
      `INSERT INTO admin_notification_settings (key, enabled, updated_by, updated_at)
       SELECT $1, $2, a.telegram_id, now()
         FROM users a
        WHERE a.telegram_id = $3 AND a.is_admin = TRUE AND a.admin_role = 'main'
          AND a.is_active = TRUE AND a.is_blocked = FALSE
       ON CONFLICT (key) DO UPDATE
         SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [key, enabled === true, adminTelegramId]
    );
    if (!rowCount) return { success: false, message: "Only a main admin can change admin alerts." };
    return { success: true, settings: await module.exports.getAdminAlertSettings() };
  },

  // who gets this alert: active main admins + active admins of the alert's role -> [{ telegramId, role }]
  async getAdminAlertRecipients(key) {
    const role = ADMIN_ALERT_ROLES[key];
    if (!role) return [];
    const { rows } = await pool.query(
      `SELECT telegram_id, admin_role FROM users
        WHERE is_admin = TRUE AND admin_role IN ('main', $1) AND is_active = TRUE AND is_blocked = FALSE`,
      [role]
    );
    return rows.map((r) => ({ telegramId: String(r.telegram_id), role: r.admin_role }));
  },

  // telegram ids of the admins who handle Pending withdrawals (withdrawal admins + main admins)
  async getWithdrawalApproverTelegramIds() {
    const { rows } = await pool.query(
      `SELECT telegram_id FROM users
        WHERE is_admin = TRUE AND admin_role IN ('main', 'withdrawal') AND is_active = TRUE AND is_blocked = FALSE`
    );
    return rows.map((r) => String(r.telegram_id));
  },

  // numbers for the Pending menu
  async getPendingCounts() {
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `SELECT
         (SELECT COUNT(*)::int FROM manual_deposit_requests WHERE status = 'pending') AS deposits,
         (SELECT COUNT(*)::int FROM withdrawals WHERE status IN ('pending', 'processing')) AS withdrawals`
    );
    return { deposits: Number(rows[0]?.deposits || 0), withdrawals: Number(rows[0]?.withdrawals || 0) };
  },

  // ------------------------------------------------------------
  // MANUAL DEPOSITS (deposit approval mode = manual)
  // The player's reference is saved in manual_deposit_requests with the payment method and the account the player
  // was shown. Nothing goes into deposits until an admin approves it with the amount that arrived.
  // ------------------------------------------------------------

  async createManualDepositRequest({ telegramId, paymentMethodId, paymentAccountId, reference, message, shownAccountName, shownAccountNumber, requestedAmount }) {
    await ensureApprovalSchema();
    const ref = String(reference || "").trim().slice(0, 100);
    if (!ref) throw new Error("Reference is required.");
    let reqAmount = Math.round(Number(requestedAmount) * 100) / 100;
    if (!Number.isFinite(reqAmount) || reqAmount <= 0 || reqAmount > 1000000) reqAmount = null;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const userResult = await client.query(
        `SELECT id, is_active, is_blocked FROM users WHERE telegram_id = $1 FOR UPDATE`,
        [telegramId]
      );
      if (userResult.rowCount !== 1) throw new Error("User not found.");
      const user = userResult.rows[0];
      if (!user.is_active) throw new Error("User account is inactive.");
      if (user.is_blocked) throw new Error("User is blocked.");
      await assertFinancialAllowed(client, user.id, "deposit");   // deposits paused: the player is told straight away

      const { rows } = await client.query(
        `INSERT INTO manual_deposit_requests
           (user_id, payment_method_id, payment_account_id, reference, message, shown_account_name, shown_account_number, requested_amount)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, reference, requested_amount`,
        [
          user.id,
          paymentMethodId || null,
          paymentAccountId || null,
          ref,
          message ? String(message).slice(0, 1000) : null,
          shownAccountName ? String(shownAccountName).slice(0, 100) : null,
          shownAccountNumber ? String(shownAccountNumber).slice(0, 100) : null,
          reqAmount
        ]
      );
      await client.query("COMMIT");
      return { success: true, request: rows[0] };
    } catch (err) {
      await safeRollback(client);
      throw err;
    } finally {
      client.release();
    }
  },

  // one request with the player, the payment method and (when the reference was used before) the deposit that has it
  async getManualDepositRequest(requestId) {
    const id = toPositiveInteger(requestId, "requestId");
    await ensureApprovalSchema();
    const { rows } = await pool.query(`${MANUAL_DEPOSIT_SQL} WHERE r.id = $1`, [id]);
    return rows[0] || null;
  },

  // Like claimPendingWithdrawals: one request at a time, locked to the admin who opened it for 5 minutes.
  // The admin's own unexpired claim comes back first; otherwise the oldest request that is free (never claimed or
  // claim expired) is claimed. Returns { success, request|null } or { success:false, message }.
  async claimManualDeposit(adminTelegramId) {
    await ensureApprovalSchema();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const adminResult = await client.query(
        `SELECT id FROM users
          WHERE telegram_id = $1 AND is_admin = TRUE AND admin_role IN ('main', 'deposit')
            AND is_active = TRUE AND is_blocked = FALSE
          LIMIT 1`,
        [adminTelegramId]
      );
      if (adminResult.rowCount !== 1) {
        await client.query("ROLLBACK");
        return { success: false, message: "Only a deposit admin or main admin can open deposits." };
      }
      const adminId = adminResult.rows[0].id;

      const { rows } = await client.query(
        `WITH candidate AS (
           SELECT r.id
             FROM manual_deposit_requests r
            WHERE r.status = 'pending'
              AND (
                r.claimed_at IS NULL
                OR r.claimed_at < NOW() - INTERVAL '${MANUAL_DEPOSIT_CLAIM_MINUTES} minutes'
                OR r.claimed_by_id = $1
              )
            ORDER BY (r.claimed_by_id = $1 AND r.claimed_at >= NOW() - INTERVAL '${MANUAL_DEPOSIT_CLAIM_MINUTES} minutes') DESC NULLS LAST,
                     r.created_at ASC, r.id ASC
            FOR UPDATE SKIP LOCKED
            LIMIT 1
         )
         UPDATE manual_deposit_requests r
            SET claimed_by_id = $1,
                claimed_at = CASE WHEN r.claimed_by_id = $1 AND r.claimed_at >= NOW() - INTERVAL '${MANUAL_DEPOSIT_CLAIM_MINUTES} minutes'
                                  THEN r.claimed_at ELSE NOW() END
           FROM candidate c
          WHERE r.id = c.id
          RETURNING r.id`,
        [adminId]
      );
      await client.query("COMMIT");
      if (!rows.length) return { success: true, request: null };
      return { success: true, request: await module.exports.getManualDepositRequest(rows[0].id) };
    } catch (err) {
      await safeRollback(client);
      console.error("claimManualDeposit error:", err);
      return { success: false, message: "Could not open the next deposit." };
    } finally {
      client.release();
    }
  },

  // is this request claimed by this admin right now? { ok } or { ok:false, message }
  async checkManualDepositClaim(requestId, adminTelegramId) {
    const id = toPositiveInteger(requestId, "requestId");
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `SELECT r.status,
              (r.claimed_by_id = a.id AND r.claimed_at >= NOW() - INTERVAL '${MANUAL_DEPOSIT_CLAIM_MINUTES} minutes') AS mine
         FROM manual_deposit_requests r
         LEFT JOIN users a ON a.telegram_id = $2
        WHERE r.id = $1`,
      [id, adminTelegramId]
    );
    if (!rows.length) return { ok: false, message: "Deposit request not found." };
    if (rows[0].status !== "pending") return { ok: false, message: `Deposit request #${id} is already ${rows[0].status}.` };
    if (!rows[0].mine) return { ok: false, expired: true, message: "⏱ This deposit is not assigned to you (or your 5 minutes ran out). Press 📥 Deposits again." };
    return { ok: true };
  },

  // receipt lookup: manual requests with this reference (newest first)
  async getManualDepositRequestsByReference(reference, limit = 5) {
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `${MANUAL_DEPOSIT_SQL} WHERE UPPER(r.reference) = UPPER($1) ORDER BY r.created_at DESC LIMIT $2`,
      [String(reference || "").trim(), Math.min(Math.max(Number(limit) || 5, 1), 20)]
    );
    return rows;
  },

  // oldest requests waiting for a deposit admin
  async getPendingManualDeposits(limit = 5) {
    const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 20);
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `${MANUAL_DEPOSIT_SQL} WHERE r.status = 'pending' ORDER BY r.created_at ASC, r.id ASC LIMIT $1`,
      [safeLimit]
    );
    return rows;
  },

  // A deposit admin (or main admin) approves a manual request with the amount that arrived. If the reference is
  // already in deposits nothing is saved and { duplicate: true, existing } comes back, so the admin can reject it.
  // Otherwise the deposit is saved and credited exactly like an automatic one (Play wallet, account balance, bonuses).
  async approveManualDeposit(requestId, adminTelegramId, typedAmount) {
    const id = toPositiveInteger(requestId, "requestId");
    const amount = Math.round(Number(typedAmount) * 100) / 100;
    await ensureApprovalSchema();
    const client = await pool.connect();
    try {
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid amount.");
      await client.query("BEGIN");

      const adminResult = await client.query(
        `SELECT id, name FROM users
          WHERE telegram_id = $1 AND is_admin = TRUE AND admin_role IN ('main', 'deposit')
            AND is_active = TRUE AND is_blocked = FALSE
          LIMIT 1`,
        [adminTelegramId]
      );
      if (adminResult.rowCount !== 1) throw new Error("Only a deposit admin or main admin can approve deposits.");
      const admin = adminResult.rows[0];

      const reqResult = await client.query(`SELECT * FROM manual_deposit_requests WHERE id = $1 FOR UPDATE`, [id]);
      if (reqResult.rowCount !== 1) throw new Error("Deposit request not found.");
      const req = reqResult.rows[0];
      if (req.status !== "pending") throw new Error(`Deposit request #${id} is already ${req.status}.`);
      const claimAgeMs = req.claimed_at ? Date.now() - new Date(req.claimed_at).getTime() : Infinity;
      if (Number(req.claimed_by_id) !== Number(admin.id) || !(claimAgeMs <= MANUAL_DEPOSIT_CLAIM_MINUTES * 60000)) {
        throw new Error("⏱ This deposit is not assigned to you (or your 5 minutes ran out). Press 📥 Deposits again.");
      }

      const dup = await client.query(
        `SELECT d.id, d.status, d.amount, d.created_at, u.name AS user_name, u.telegram_id
           FROM deposits d JOIN users u ON u.id = d.user_id
          WHERE UPPER(d.reference) = UPPER($1)
          LIMIT 1`,
        [req.reference]
      );
      if (dup.rowCount) {
        await client.query("ROLLBACK");
        return { success: false, duplicate: true, existing: dup.rows[0], message: `Reference ${req.reference} already exists in deposit #${dup.rows[0].id}.` };
      }

      const userResult = await client.query(
        `SELECT id, telegram_id, name, is_active, is_blocked FROM users WHERE id = $1 FOR UPDATE`,
        [req.user_id]
      );
      if (userResult.rowCount !== 1) throw new Error("User not found.");
      const user = userResult.rows[0];
      if (user.is_blocked) throw new Error("User is blocked.");
      if (!user.is_active) throw new Error("User account is inactive.");
      await assertFinancialAllowed(client, user.id, "deposit");

      const accountResult = await client.query(
        `SELECT id, payment_method_id FROM payment_accounts
          WHERE id = $1 AND is_active = TRUE AND is_removed = FALSE
          FOR UPDATE`,
        [req.payment_account_id]
      );
      if (accountResult.rowCount !== 1) throw new Error("The payment account shown to the player is no longer active.");
      const account = accountResult.rows[0];

      const ruleResult = await client.query(
        `SELECT * FROM get_active_deposit_rule($1, $2, $3)`,
        [account.payment_method_id, account.id, amount]
      );
      if (ruleResult.rowCount !== 1 || !ruleResult.rows[0].id) {
        throw new Error(`No active deposit rule allows ${amount} ETB (check 📏 Rules -> Deposit rules).`);
      }

      const depositResult = await client.query(
        `INSERT INTO deposits (user_id, payment_account_id, deposit_method_id, amount, reference, rule_id, status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending', NOW(), NOW())
         RETURNING id, reference, amount, rule_id, status`,
        [user.id, account.id, account.payment_method_id, amount, req.reference, ruleResult.rows[0].id]
      );
      const deposit = depositResult.rows[0];

      const credited = await creditPendingDepositTx(client, {
        userId: user.id,
        telegramId: user.telegram_id,
        deposit,
        paymentAccountId: account.id,
        amount,
        receiptNo: req.reference,
        adminId: admin.id
      });

      await client.query(
        `UPDATE manual_deposit_requests
            SET status = 'approved', amount = $2, deposit_id = $3, handled_by_id = $4, handled_at = NOW(),
                claimed_by_id = NULL, claimed_at = NULL
          WHERE id = $1`,
        [id, amount, deposit.id, admin.id]
      );

      await client.query("COMMIT");

      return {
        success: true,
        request: { id, reference: req.reference },
        deposit: { id: deposit.id, reference: deposit.reference, amount },
        user: { id: user.id, telegramId: String(user.telegram_id), name: user.name },
        admin: { id: admin.id, name: admin.name },
        wallet: {
          mainBalance: Number(credited.balances.main_balance),
          playBalance: Number(credited.balances.play_balance),
          totalBalance: Number(credited.balances.total_balance)
        },
        bonuses: { count: credited.awardedBonuses.length, awarded: credited.awardedBonuses }
      };
    } catch (err) {
      await safeRollback(client);
      if (err?.code === "23505") {
        return { success: false, duplicate: true, existing: null, message: "This reference already exists in deposits." };
      }
      const blocked = parseFeatureDisabled(err);
      if (!blocked) console.error("approveManualDeposit error:", err.message);
      return {
        success: false,
        message: blocked
          ? (blocked.scope === "system" ? "Deposits are paused for everyone (Money Controls)." : "Deposits are restricted for this player (Money Controls).")
          : (err?.message || "Deposit approval failed.")
      };
    } finally {
      client.release();
    }
  },

  // A deposit admin (or main admin) rejects a manual request. Nothing was saved in deposits.
  async rejectManualDeposit(requestId, adminTelegramId, reason) {
    const id = toPositiveInteger(requestId, "requestId");
    const cleanReason = String(reason || "Rejected by admin").trim().slice(0, 150);
    await ensureApprovalSchema();
    const { rows } = await pool.query(
      `UPDATE manual_deposit_requests r
          SET status = 'rejected', rejection_reason = $3, handled_by_id = a.id, handled_at = NOW(),
              claimed_by_id = NULL, claimed_at = NULL
         FROM users a, users p
        WHERE r.id = $1 AND r.status = 'pending'
          AND r.claimed_by_id = a.id AND r.claimed_at >= NOW() - INTERVAL '${MANUAL_DEPOSIT_CLAIM_MINUTES} minutes'
          AND p.id = r.user_id
          AND a.telegram_id = $2 AND a.is_admin = TRUE AND a.admin_role IN ('main', 'deposit')
          AND a.is_active = TRUE AND a.is_blocked = FALSE
        RETURNING r.id, r.reference, p.telegram_id, a.name AS admin_name`,
      [id, adminTelegramId, cleanReason]
    );
    if (!rows.length) {
      const chk = await module.exports.checkManualDepositClaim(id, adminTelegramId);
      return { success: false, message: chk.ok ? "Deposit rejection failed." : chk.message };
    }
    return {
      success: true,
      request: { id: rows[0].id, reference: rows[0].reference, reason: cleanReason },
      user: { telegramId: String(rows[0].telegram_id) },
      admin: { name: rows[0].admin_name }
    };
  },

  // Withdraw approval mode = auto: the bot approves a new request that passed every safety check (not needs_review).
  // It picks the active payment account of the same method with the most money that can cover the amount, takes the
  // amount off that account and marks the request approved (approved_by_id NULL = the bot). An admin still sends the
  // money. Returns { success:false, reason } and leaves the request in Pending when it cannot be approved.
  async autoApproveWithdrawal(withdrawalId) {
    const id = toPositiveInteger(withdrawalId, "withdrawalId");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const wResult = await client.query(
        `SELECT w.*, u.telegram_id, u.name
           FROM withdrawals w JOIN users u ON u.id = w.user_id
          WHERE w.id = $1
          FOR UPDATE OF w`,
        [id]
      );
      if (wResult.rowCount !== 1) throw new Error("Withdrawal request not found.");
      const w = wResult.rows[0];
      if (w.status !== "pending") { await client.query("ROLLBACK"); return { success: false, reason: "not_pending" }; }
      if (w.needs_review === true) { await client.query("ROLLBACK"); return { success: false, reason: "needs_review" }; }
      if (!w.transaction_id) { await client.query("ROLLBACK"); return { success: false, reason: "no_reservation" }; }

      const amount = Number(w.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Invalid withdrawal amount.");

      const accountResult = await client.query(
        `SELECT id, account_number, account_name, balance
           FROM payment_accounts
          WHERE payment_method_id = $1 AND is_active = TRUE AND is_removed = FALSE AND balance >= $2
          ORDER BY balance DESC, id ASC
          LIMIT 1
          FOR UPDATE`,
        [w.payment_method_id, amount]
      );
      if (accountResult.rowCount !== 1) { await client.query("ROLLBACK"); return { success: false, reason: "no_account_balance" }; }
      const account = accountResult.rows[0];

      const accountUpdate = await client.query(
        `UPDATE payment_accounts SET balance = balance - $1, updated_at = NOW()
          WHERE id = $2 AND balance >= $1
          RETURNING balance`,
        [amount, account.id]
      );
      if (accountUpdate.rowCount !== 1) throw new Error("Payment account balance could not be updated.");

      const update = await client.query(
        `UPDATE withdrawals
            SET payment_account_id = $1, approved_by_id = NULL, rejected_by_id = NULL, status = 'approved',
                rejection_reason = NULL, claimed_by_id = NULL, claimed_at = NULL,
                processed_at = NOW(), updated_at = NOW()
          WHERE id = $2 AND status = 'pending'
          RETURNING *`,
        [account.id, id]
      );
      if (update.rowCount !== 1) throw new Error("Withdrawal could not be approved.");

      await client.query("COMMIT");

      const bal = await pool.query(
        `SELECT main_balance FROM user_wallet_balances WHERE user_id = $1`,
        [w.user_id]
      );

      return {
        success: true,
        withdrawal_id: id,
        telegram_id: String(w.telegram_id),
        user_name: w.name,
        amount,
        account_number: w.account_number,
        account_name: w.account_name,
        payment_account_number: account.account_number,
        payment_account_name: account.account_name,
        payment_account_balance_after: Number(accountUpdate.rows[0].balance),
        mainBalance: Number(bal.rows[0]?.main_balance || 0)
      };
    } catch (err) {
      await safeRollback(client);
      console.error("autoApproveWithdrawal error:", err);
      return { success: false, reason: "error", message: err?.message || "Automatic approval failed." };
    } finally {
      client.release();
    }
  },

  // ============================================================
  // GAMES
  // ============================================================

    async createBingoGame(
    roomId,
    stakeId,
    selectedCards
  ) {
    const room = toPositiveInteger(
      roomId,
      "roomId"
    );

    if (
      stakeId === null ||
      stakeId === undefined ||
      String(stakeId).trim() === ""
    ) {
      throw new Error("stakeId is required.");
    }

    const stake = String(stakeId).trim();

    if (!Array.isArray(selectedCards)) {
      throw new Error(
        "selectedCards must be an array."
      );
    }

    if (selectedCards.length === 0) {
      throw new Error(
        "At least one selected card is required."
      );
    }

    /*
     * The PostgreSQL function is now responsible for:
     *
     * - validating the room
     * - validating the stake
     * - validating room/stake availability
     * - reading card_count from bingo_rooms
     * - reading max_cards_per_player from bingo_rooms
     * - reading commission_rule_id from bingo_rooms
     * - reading commission_rate from bingo_commission_rules
     * - reading stake amount from bingo_stakes
     * - reading Bingo game-system configuration
     * - generating the game code
     * - generating the internal idempotency key
     * - charging each accepted card
     * - creating participants
     * - creating participant cards
     * - calculating gross pot
     * - calculating commission
     * - calculating prize pool
     *
     * Node.js should NOT duplicate any of that logic.
     */

    const { rows } = await pool.query(
      `
      SELECT public.create_bingo_game_from_selections(
        $1::bigint,
        $2::varchar,
        $3::jsonb
      ) AS result
      `,
      [
        room,
        stake,
        JSON.stringify(selectedCards)
      ]
    );

    const result =
      rows[0]?.result;

    if (!result) {
      throw new Error(
        "Failed to create Bingo game."
      );
    }

    return result;
  },

  async getBingoGameByCode(
  gameCode
) {
  const code =
    String(gameCode || "")
      .trim()
      .toUpperCase();

  if (!code) {
    throw new Error(
      "gameCode is required."
    );
  }

  const { rows } =
    await pool.query(
      `
      SELECT *
      FROM bingo_games
      WHERE game_code = $1
      LIMIT 1
      `,
      [code]
    );

  return rows[0] || null;
},

  /**
   * One cartela of a player in a game (bingo_participant_cards) together with his participant row.
   */
  async getBingoParticipant(
  gameId,
  userId,
  cardId
) {
  const game = toPositiveInteger(gameId, "gameId");
  const user = toPositiveInteger(userId, "userId");
  const card = toPositiveInteger(cardId, "cardId");

  const { rows } =
    await pool.query(
      `
      SELECT
        bp.*,
        pc.id          AS participant_card_id,
        pc.card_id     AS card_id,
        pc.card_data   AS card_data,
        pc.transaction_id AS card_transaction_id,
        pc.is_disqualified AS card_disqualified,
        g.game_code,
        g.status AS game_status
      FROM bingo_participants bp
      JOIN bingo_participant_cards pc
        ON pc.participant_id = bp.id
      JOIN bingo_games g
        ON g.id = bp.game_id
      WHERE bp.game_id = $1
        AND bp.user_id = $2
        AND pc.card_id = $3
      LIMIT 1
      `,
      [game, user, card]
    );

  return rows[0] || null;
},

  /**
   * Every cartela a player has in a game (one row per cartela).
   */
  async getBingoUserParticipants(
  gameId,
  userId
) {
  const game = toPositiveInteger(gameId, "gameId");
  const user = toPositiveInteger(userId, "userId");

  const { rows } =
    await pool.query(
      `
      SELECT
        pc.id              AS id,
        bp.id              AS participant_id,
        bp.game_id,
        bp.user_id,
        pc.card_id,
        pc.card_data,
        pc.transaction_id,
        bp.amount_paid,
        bp.status,
        EXISTS (
          SELECT 1
          FROM bingo_winners w
          WHERE w.game_id = pc.game_id
            AND w.participant_id = pc.participant_id
            AND w.card_id = pc.card_id
        )                  AS is_winner,
        (bp.is_disqualified OR pc.is_disqualified) AS is_disqualified,
        bp.amount_won,
        bp.joined_at
      FROM bingo_participants bp
      JOIN bingo_participant_cards pc
        ON pc.participant_id = bp.id
      WHERE bp.game_id = $1
        AND bp.user_id = $2
      ORDER BY pc.card_id
      `,
      [game, user]
    );

  return rows;
},

  /**
   * Every cartela of the players who are still in a game (active and not disqualified).
   */
  async getActiveBingoParticipants(
  gameId
) {
  const game = toPositiveInteger(gameId, "gameId");

  const { rows } =
    await pool.query(
      `
      SELECT
        pc.id              AS id,
        bp.id              AS participant_id,
        bp.game_id,
        bp.user_id,
        pc.card_id,
        pc.card_data,
        pc.transaction_id,
        bp.amount_paid,
        bp.status,
        bp.is_disqualified,
        bp.amount_won,
        bp.joined_at
      FROM bingo_participants bp
      JOIN bingo_participant_cards pc
        ON pc.participant_id = bp.id
      WHERE bp.game_id = $1
        AND bp.status = 'active'
        AND bp.is_disqualified = FALSE
        AND pc.is_disqualified = FALSE
      ORDER BY pc.id
      `,
      [game]
    );

  return rows;
},

 

     async endBingoGame(
  gameId,
  winnerParticipantCardIds,
  calledNumbers
) {
  const game = toPositiveInteger(
    gameId,
    "gameId"
  );

  if (!Array.isArray(winnerParticipantCardIds)) {
    throw new Error(
      "winnerParticipantCardIds must be an array."
    );
  }

  if (winnerParticipantCardIds.length === 0) {
    throw new Error(
      "At least one winning card is required."
    );
  }

  const winnerIds =
    winnerParticipantCardIds.map((id) =>
      toPositiveInteger(
        id,
        "winnerParticipantCardId"
      )
    );

  if (!Array.isArray(calledNumbers)) {
    throw new Error(
      "calledNumbers must be an array."
    );
  }

  if (calledNumbers.length === 0) {
    throw new Error(
      "At least one called number is required."
    );
  }

  const numbersCalled =
    calledNumbers.map((number) =>
      toPositiveInteger(
        number,
        "calledNumber"
      )
    );

  const { rows } = await pool.query(
    `
    SELECT public.end_bingo_game(
      $1::integer,
      $2::integer[],
      $3::integer[]
    ) AS result
    `,
    [
      game,
      winnerIds,
      numbersCalled
    ]
  );

  return rows[0]?.result || null;
},

  /**
   * The game of a room that is still open (waiting / selection / playing), with its players and their cartelas.
   */
  async getActiveBingoGame(
  roomId
) {
  const { rows } = await pool.query(
    `
    SELECT
      g.*,

      COALESCE(
        (
          SELECT json_agg(
            json_build_object(
              'id',              bp.id,
              'user_id',         bp.user_id,
              'amount_paid',     bp.amount_paid,
              'status',          bp.status,
              'is_disqualified', bp.is_disqualified,
              'amount_won',      bp.amount_won,
              'joined_at',       bp.joined_at,
              'cards', COALESCE(
                (
                  SELECT json_agg(
                    json_build_object(
                      'id',              pc.id,
                      'card_id',         pc.card_id,
                      'card_data',       pc.card_data,
                      'transaction_id',  pc.transaction_id,
                      'is_disqualified', pc.is_disqualified
                    )
                    ORDER BY pc.id
                  )
                  FROM bingo_participant_cards pc
                  WHERE pc.participant_id = bp.id
                ),
                '[]'::json
              )
            )
            ORDER BY bp.id
          )
          FROM bingo_participants bp
          WHERE bp.game_id = g.id
        ),
        '[]'::json
      ) AS participants

    FROM bingo_games g

    WHERE g.room_id = $1
      AND g.status IN (
        'waiting',
        'selection',
        'playing'
      )

    ORDER BY g.created_at DESC

    LIMIT 1
    `,
    [roomId]
  );

  return rows[0] || null;
},



  // ============================================================
  // LEADERBOARD
  // ============================================================

  // Top winners for the in-game "Winners" screen.
  // period: 'today' (Ethiopia calendar day) | '7d' | '30d' | '1y'. Returns up to `limit` rows.
  async getTopWinners(period = "today", limit = 100) {
    const p = { today: "today", "7d": "7", "30d": "30", "1y": "365" }[period] || "today";
    const { rows } = await pool.query(
      `
      WITH bounds AS (
        SELECT CASE WHEN $1 = 'today'
                 THEN date_trunc('day', now() AT TIME ZONE 'Africa/Addis_Ababa') AT TIME ZONE 'Africa/Addis_Ababa'
                 ELSE now() - ($1::int * interval '1 day') END AS since
      )
      SELECT u.telegram_id, u.name,
             SUM(bp.amount_won)::numeric(18,2)        AS total,
             COUNT(DISTINCT bp.game_id)::int          AS wins,
             MAX(bp.amount_won)::numeric(18,2)        AS best
      FROM bingo_participants bp
      JOIN bingo_games g ON g.id = bp.game_id AND g.status = 'completed'
      JOIN users u ON u.id = bp.user_id
      CROSS JOIN bounds b
      WHERE bp.amount_won > 0
        AND bp.is_disqualified = FALSE
        AND u.is_blocked = FALSE
        AND COALESCE(g.ended_at, g.created_at) >= b.since
      GROUP BY u.id, u.telegram_id, u.name
      ORDER BY SUM(bp.amount_won) DESC, COUNT(DISTINCT bp.game_id) DESC, u.id
      LIMIT $2
      `,
      [p, Math.max(1, Math.min(200, Number(limit) || 100))]
    );
    return rows;
  },

  async getLeaderboard(
    limit = 10
  ) {

    const safeLimit =
      Math.min(
        Math.max(
          Number(limit) || 10,
          1
        ),
        100
      );

    // Built from the game tables: total won, games played, games won and win rate per player.
    const { rows } =
      await pool.query(
        `
        SELECT
          u.name,
          COUNT(DISTINCT bp.game_id) FILTER (WHERE bp.amount_won > 0)::int AS total_wins,
          COUNT(DISTINCT bp.game_id)::int                                  AS total_games,
          COALESCE(SUM(bp.amount_won), 0)::numeric                         AS total_winnings,
          COALESCE(
            ROUND(
              100.0
              * COUNT(DISTINCT bp.game_id) FILTER (WHERE bp.amount_won > 0)
              / NULLIF(COUNT(DISTINCT bp.game_id), 0),
              2
            ),
            0
          )::numeric                                                       AS win_rate
        FROM bingo_participants bp
        JOIN bingo_games g
          ON g.id = bp.game_id
         AND g.status = 'completed'
        JOIN users u
          ON u.id = bp.user_id
        WHERE u.is_active = TRUE
          AND u.is_blocked = FALSE
        GROUP BY u.id, u.name
        ORDER BY total_winnings DESC, total_wins DESC, u.id
        LIMIT $1
        `,
        [safeLimit]
      );

    return rows;
  },

	// Deposit limits shown to the user: the most specific ACTIVE row of deposit_rules for this payment account / method
	// (account rule first, then method rule, then a rule for everything). Returns { min, max } - null means "no limit".
	async getDepositLimits(paymentMethodId, paymentAccountId) {
	  try {
	    const { rows } = await pool.query(
	      `
	      SELECT minimum_amount, maximum_amount
	      FROM deposit_rules dr
	      WHERE dr.is_active = TRUE
	        AND (dr.starts_at IS NULL OR dr.starts_at <= NOW())
	        AND (dr.ends_at   IS NULL OR dr.ends_at   >= NOW())
	        AND (dr.payment_method_id  IS NULL OR dr.payment_method_id  = $1)
	        AND (dr.payment_account_id IS NULL OR dr.payment_account_id = $2)
	      ORDER BY
	        CASE WHEN dr.payment_account_id = $2 THEN 0 ELSE 1 END,
	        CASE WHEN dr.payment_method_id  = $1 THEN 0 ELSE 1 END,
	        dr.id DESC
	      LIMIT 1
	      `,
	      [paymentMethodId, paymentAccountId]
	    );
	    const r = rows[0];
	    return {
	      min: r && r.minimum_amount !== null ? Number(r.minimum_amount) : null,
	      max: r && r.maximum_amount !== null ? Number(r.maximum_amount) : null
	    };
	  } catch (err) {
	    console.error("Deposit limits error:", err.message);
	    return { min: null, max: null };
	  }
	},

	// Withdrawal limits for a payment method: the most specific ACTIVE row of withdrawal_rules
	// (a rule for this method first, then a rule for every method; newest wins). Returns { min, max, hasRule }.
	// No matching rule -> min falls back to DEFAULT_WITHDRAW_MIN (the old hard-coded 50 ETB), max = no limit.
	DEFAULT_WITHDRAW_MIN: 50,
	async getWithdrawalLimits(paymentMethodId) {
	  const fallback = { min: this.DEFAULT_WITHDRAW_MIN, max: null, hasRule: false };
	  try {
	    const { rows } = await pool.query(
	      `
	      SELECT minimum_amount, maximum_amount
	      FROM withdrawal_rules wr
	      WHERE wr.is_active = TRUE
	        AND (wr.starts_at IS NULL OR wr.starts_at <= NOW())
	        AND (wr.ends_at   IS NULL OR wr.ends_at   >= NOW())
	        AND (wr.payment_method_id IS NULL OR wr.payment_method_id = $1)
	      ORDER BY
	        CASE WHEN wr.payment_method_id = $1 THEN 0 ELSE 1 END,
	        wr.id DESC
	      LIMIT 1
	      `,
	      [paymentMethodId ?? null]
	    );
	    const r = rows[0];
	    if (!r) return fallback;
	    return {
	      min: r.minimum_amount !== null ? Number(r.minimum_amount) : this.DEFAULT_WITHDRAW_MIN,
	      max: r.maximum_amount !== null ? Number(r.maximum_amount) : null,
	      hasRule: true
	    };
	  } catch (err) {
	    console.error("Withdrawal limits error:", err.message);
	    return fallback;
	  }
	},

	// ============================================================
	// RULE MANAGER (admin): deposit_rules, withdrawal_rules, transfer_rules
	// kind: "deposit" | "withdrawal" | "transfer". Only the columns listed here can be written.
	// ============================================================
	ruleKinds: {
	  deposit:    { table: "deposit_rules",    cols: ["name", "payment_method_id", "payment_account_id", "minimum_amount", "maximum_amount", "is_active"] },
	  withdrawal: { table: "withdrawal_rules", cols: ["name", "payment_method_id", "payment_account_id", "minimum_amount", "maximum_amount", "is_active"] },
	  transfer:   { table: "transfer_rules",   cols: ["wallet_type", "period", "minimum_transfer_amount", "maximum_transfer_amount", "maximum_transfer_count",
	                                              "maximum_period_amount", "minimum_remaining_balance", "priority", "description", "is_active"] }
	},

	// turns a database CHECK / FK error into a sentence for the admin
	ruleError(err) {
	  const c = String(err?.constraint || "");
	  const m = String(err?.message || "");
	  if (/amount_range/.test(c)) return "The minimum can not be bigger than the maximum.";
	  if (/positive_(minimum|maximum)|_maximum_check|_period_amount_check/.test(c)) return "Limits must be greater than zero.";
	  if (/minimum_check|remaining_balance_check/.test(c)) return "The value can not be negative.";
	  if (/date_range/.test(c)) return "The end date must be after the start date.";
	  if (err?.code === "23505") return "A rule with this code already exists.";
	  if (err?.code === "22003" || /out of range|numeric field overflow/i.test(m)) return "That number is too large.";
	  return null;
	},

	async listRules(kind) {
	  const k = this.ruleKinds[kind];
	  if (!k) throw new Error("bad rule kind");
	  const sql = kind === "transfer"
	    ? `SELECT * FROM transfer_rules ORDER BY is_active DESC, wallet_type, CASE period WHEN 'daily' THEN 1 WHEN 'weekly' THEN 2 WHEN 'monthly' THEN 3 WHEN 'quarterly' THEN 4 ELSE 5 END, priority DESC, id`
	    : `SELECT r.*, pm.name AS method_name, pa.account_number, pa.account_name
	       FROM ${k.table} r
	       LEFT JOIN payment_methods pm ON pm.id = r.payment_method_id
	       LEFT JOIN payment_accounts pa ON pa.id = r.payment_account_id
	       ORDER BY r.is_active DESC, r.id DESC`;
	  const { rows } = await pool.query(sql);
	  return rows;
	},

	async getRule(kind, id) {
	  const k = this.ruleKinds[kind];
	  if (!k) throw new Error("bad rule kind");
	  const sql = kind === "transfer"
	    ? `SELECT * FROM transfer_rules WHERE id = $1`
	    : `SELECT r.*, pm.name AS method_name, pa.account_number, pa.account_name
	       FROM ${k.table} r
	       LEFT JOIN payment_methods pm ON pm.id = r.payment_method_id
	       LEFT JOIN payment_accounts pa ON pa.id = r.payment_account_id
	       WHERE r.id = $1`;
	  const { rows } = await pool.query(sql, [id]);
	  return rows[0] || null;
	},

	// creates an INACTIVE draft; the admin fills it in and activates it
	async createRuleDraft(kind, adminUserId, fields = {}) {
	  if (kind === "transfer") {
	    const { rows } = await pool.query(
	      `INSERT INTO transfer_rules (wallet_type, period, minimum_transfer_amount, is_active, description)
	       VALUES ($1, $2, 0, FALSE, $3) RETURNING *`,
	      [fields.wallet_type, fields.period, fields.description || null]
	    );
	    return rows[0];
	  }
	  const k = this.ruleKinds[kind];
	  if (!k) throw new Error("bad rule kind");
	  const code = (kind === "deposit" ? "dep_" : "wd_") + Date.now().toString(36);
	  const { rows } = await pool.query(
	    `INSERT INTO ${k.table} (code, name, is_active, created_by) VALUES ($1, $2, FALSE, $3) RETURNING *`,
	    [code, fields.name || "New rule", adminUserId]
	  );
	  return rows[0];
	},

	async updateRule(kind, id, patch) {
	  const k = this.ruleKinds[kind];
	  if (!k) throw new Error("bad rule kind");
	  const keys = Object.keys(patch).filter((c) => k.cols.includes(c));
	  if (!keys.length) throw new Error("nothing to update");
	  const sets = keys.map((c, i) => `${c} = $${i + 2}`).join(", ");
	  const { rows } = await pool.query(
	    `UPDATE ${k.table} SET ${sets} WHERE id = $1 RETURNING id`,
	    [id, ...keys.map((c) => patch[c])]
	  );
	  return rows.length > 0;
	},

	// removes the rule; when old records still point to it the rule is only switched off ("deactivated")
	async deleteRule(kind, id) {
	  const k = this.ruleKinds[kind];
	  if (!k) throw new Error("bad rule kind");
	  try {
	    const { rowCount } = await pool.query(`DELETE FROM ${k.table} WHERE id = $1`, [id]);
	    return rowCount ? "deleted" : "missing";
	  } catch (err) {
	    if (err.code === "23503") {
	      await pool.query(`UPDATE ${k.table} SET is_active = FALSE WHERE id = $1`, [id]);
	      return "deactivated";
	    }
	    throw err;
	  }
	},

	async getRuleCounts() {
	  const { rows } = await pool.query(
	    `SELECT (SELECT COUNT(*) FROM deposit_rules WHERE is_active)::int AS d,
	            (SELECT COUNT(*) FROM withdrawal_rules WHERE is_active)::int AS w,
	            (SELECT COUNT(*) FROM transfer_rules WHERE is_active)::int AS t`
	  );
	  return rows[0];
	},

	async listPaymentMethodsForRules() {
	  const { rows } = await pool.query(`SELECT id, name, emoji FROM payment_methods WHERE is_active = TRUE ORDER BY id`);
	  return rows;
	},

	async listPaymentAccountsForRules(methodId) {
	  const { rows } = await pool.query(
	    `SELECT id, account_number, account_name FROM payment_accounts
	     WHERE payment_method_id = $1 AND is_removed = FALSE ORDER BY id`, [methodId]);
	  return rows;
	},

	// Sign-up bonus (signup_bonus.sql). Returns { awarded, amount } - never throws, so a bonus problem can not break registration.
	async awardSignupBonus(userId) {
	  try {
	    const { rows } = await pool.query(
	      "SELECT awarded, bonus_amount FROM award_signup_bonus($1::integer)",
	      [userId]
	    );
	    const r = rows[0];
	    return r && r.awarded === true ? { awarded: true, amount: r.bonus_amount } : { awarded: false, amount: 0 };
	  } catch (err) {
	    console.error("Sign-up bonus error:", err.message);
	    return { awarded: false, amount: 0 };
	  }
	},

	async getUserWalletBalances(telegramId) {
    const { rows }  = await pool.query(
        `
        SELECT *
        FROM get_user_wallet_balances($1::bigint)
        `,
        [telegramId]
    );

      return rows[0] || null;
},

  // ============================================================
  // GAME-SERVER HELPERS (read-only) - added for the Node game server
  // ============================================================

  /**
   * Account flags the game server needs (admin / blocked / inactive).
   * Reads only columns that exist in users, so it works with the current schema
   * (getAdminByTelegramId / getUserByTelegramId also read * columns).
   *
   * @param {number|string} telegramId
   * @returns {Promise<{id:number,is_admin:boolean,admin_role:string|null,is_active:boolean,is_blocked:boolean}|null>}
   */
  /**
   * Account restrictions of these Telegram ids, one query for all of them.
   * blocked  = is_blocked  -> no access at all
   * inactive = is_active = false (and not blocked) -> may watch, cannot play
   * @param {Array<string|number>} telegramIds
   * @returns {Promise<{blocked:string[], inactive:string[]}>}
   */
  async getAccountRestrictions(telegramIds) {
    const ids = (telegramIds || []).map(String).filter((x) => /^\d+$/.test(x));
    if (!ids.length) return { blocked: [], inactive: [] };
    const { rows } = await pool.query(
      `
      SELECT telegram_id::text AS telegram_id, is_blocked, is_active
      FROM users
      WHERE telegram_id = ANY($1::bigint[])
        AND (is_blocked = TRUE OR is_active = FALSE)
      `,
      [ids]
    );
    return {
      blocked: rows.filter((r) => r.is_blocked === true).map((r) => r.telegram_id),
      inactive: rows.filter((r) => r.is_blocked !== true && r.is_active === false).map((r) => r.telegram_id),
    };
  },

  /**
   * Which of these Telegram ids belong to a blocked or deactivated account (one query for all of them).
   * @param {Array<string|number>} telegramIds
   * @returns {Promise<string[]>} the blocked / inactive ids, as strings
   */
  async getBlockedTelegramIds(telegramIds) {
    const ids = (telegramIds || []).map(String).filter((x) => /^\d+$/.test(x));
    if (!ids.length) return [];
    const { rows } = await pool.query(
      `
      SELECT telegram_id::text AS telegram_id
      FROM users
      WHERE telegram_id = ANY($1::bigint[])
        AND (is_blocked = TRUE OR is_active = FALSE)
      `,
      [ids]
    );
    return rows.map((r) => r.telegram_id);
  },

  async getBingoUserFlags(telegramId) {
    const { rows } = await pool.query(
      `
      SELECT
        id,
        is_admin,
        admin_role,
        is_active,
        is_blocked
      FROM users
      WHERE telegram_id = $1::bigint
      LIMIT 1
      `,
      [telegramId]
    );

    return rows[0] || null;
  },

  /**
   * Database ids of the cartelas of a game.
   * end_bingo_game() expects THESE ids (bingo_participant_cards.id), not the
   * cartela numbers (1-400), so the game server loads them once after the game
   * is created.
   *
   * @param {number} gameId
   * @returns {Promise<Array<{participant_card_id:number,user_id:number,card_id:number}>>}
   */
  async getBingoGameCardIds(gameId) {
    const game = toPositiveInteger(gameId, "gameId");

    const mapRows = (rows) =>
      rows.map((r) => ({
        participant_card_id: Number(r.participant_card_id),
        user_id: Number(r.user_id),
        card_id: Number(r.card_id),
      }));

    const { rows } = await pool.query(
      `
      SELECT
        pc.id::bigint        AS participant_card_id,
        bp.user_id::integer  AS user_id,
        pc.card_id::integer  AS card_id
      FROM bingo_participant_cards pc
      JOIN bingo_participants bp
        ON bp.id = pc.participant_id
      WHERE pc.game_id = $1
      ORDER BY pc.id
      `,
      [game]
    );

    return mapRows(rows);
  },

  /**
   * Store the numbers drawn in a game, in the order they were called (bingo_games.called_numbers).
   * This is the audit trail needed to settle a dispute ("number X was never called").
   *
   * @param {number} gameId
   * @param {number[]} numbers
   */
  async saveBingoCalledNumbers(gameId, numbers) {
    const game = toPositiveInteger(gameId, "gameId");

    const list = (Array.isArray(numbers) ? numbers : [])
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 75);

    await pool.query(
      `
      UPDATE public.bingo_games
      SET called_numbers = $2::integer[]
      WHERE id = $1::integer
      `,
      [game, list]
    );
  },

  /**
   * Games that were created but never finished (status waiting / selection).
   * While one is open, no new game can be created for the same room + stake.
   *
   * @param {number|null} roomId   optional
   * @param {string|null} stakeId  optional database stake id (e.g. "S5")
   * @returns {Promise<Array<{id:number,game_code:string,room_id:number,stake_id:string,
   *   status:string,age_seconds:number,winners:number}>>}
   */
  async getUnfinishedBingoGames(roomId = null, stakeId = null) {
    const { rows } = await pool.query(
      `
      SELECT
        g.id::integer     AS id,
        g.game_code       AS game_code,
        g.room_id::bigint AS room_id,
        g.stake_id        AS stake_id,
        g.status          AS status,
        EXTRACT(EPOCH FROM (NOW() - g.created_at))::integer AS age_seconds,
        (
          SELECT COUNT(*)
          FROM public.bingo_winners w
          WHERE w.game_id = g.id
        )::integer        AS winners
      FROM public.bingo_games g
      WHERE g.status IN ('waiting', 'selection')
        AND ($1::bigint  IS NULL OR g.room_id  = $1::bigint)
        AND ($2::varchar IS NULL OR g.stake_id = $2::varchar)
      ORDER BY g.created_at
      `,
      [roomId, stakeId]
    );

    return rows.map((r) => ({
      id: Number(r.id),
      game_code: r.game_code,
      room_id: Number(r.room_id),
      stake_id: r.stake_id,
      status: r.status,
      age_seconds: Number(r.age_seconds) || 0,
      winners: Number(r.winners) || 0,
    }));
  },

  /**
   * Store the fairness commitment (SHA-256 of salt + call order), the salt and the call order of a game.
   * Write-once (a database trigger refuses any later change). The order and salt are only shown publicly after the game is over.
   * @returns {Promise<boolean>} true when saved
   */
  async saveBingoFairness(gameId, commitment, order, salt) {
    const game = toPositiveInteger(gameId, "gameId");
    if (!/^[0-9a-f]{64}$/.test(String(commitment))) throw new Error("bad commitment");
    if (!Array.isArray(order) || order.length !== 75) throw new Error("bad order");
    const { rowCount } = await pool.query(
      `UPDATE public.bingo_games
          SET fairness_commitment = $2, fairness_salt = $3, fairness_order = $4::integer[]
        WHERE id = $1::integer AND fairness_commitment IS NULL`,
      [game, String(commitment), String(salt), order.map(Number)]
    );
    return rowCount > 0;
  },

  /** Public data of one game for the /verify page (order + salt only after the game is over). */
  async getBingoFairness(gameCode) {
    const { rows } = await pool.query(
      `SELECT * FROM public.get_bingo_fairness($1::text)`,
      [String(gameCode || "").slice(0, 40)]
    );
    return rows[0] || null;
  },

  /**
   * Record the moment the numbers start being called (bingo_games.started_at).
   * Only started_at is set: the status stays 'selection' until the game is settled, because the unique index
   * uq_bingo_games_active_room_stake and the stuck-game recovery rely on it.
   * @param {number} gameId
   * @returns {Promise<boolean>} true when the time was recorded
   */
  async markBingoGameStarted(gameId) {
    const game = toPositiveInteger(gameId, "gameId");
    const { rowCount } = await pool.query(
      `UPDATE public.bingo_games
          SET started_at = NOW()
        WHERE id = $1::integer
          AND started_at IS NULL
          AND status IN ('waiting', 'selection')`,
      [game]
    );
    return rowCount > 0;
  },

  /**
   * Cancel an unfinished game and refund every player (see cancel_bingo_game.sql).
   *
   * @param {number} gameId
   * @param {string} reason
   * @returns {Promise<object|null>}
   */
  async cancelBingoGame(gameId, reason = "game_cancelled") {
    const game = toPositiveInteger(gameId, "gameId");

    const { rows } = await pool.query(
      `
      SELECT public.cancel_bingo_game(
        $1::integer,
        $2::text
      ) AS result
      `,
      [game, String(reason || "game_cancelled")]
    );

    return rows[0]?.result || null;
  },

  /**
   * Refund details of a cancelled game, one row per player (for the refund message the game server sends).
   * Amounts come from the refund transactions that cancel_bingo_game() wrote (refund_stake() reverses every
   * wallet the stake was taken from), so the wallet split is exactly what the player got back.
   *
   * @param {number} gameId
   * @returns {Promise<Array<{user_id:number,telegram_id:string,language:string,game_code:string,
   *   stake_amount:string,cards:number,card_ids:number[],refunded_total:string,main:string,play:string,bonus:string}>>}
   */
  async getGameRefundNotices(gameId) {
    const game = toPositiveInteger(gameId, "gameId");

    const { rows } = await pool.query(
      `
      WITH refunded AS (
        SELECT bp.user_id, pc.id AS participant_card_id, pc.card_id, ft.id AS refund_tx_id
        FROM public.bingo_participant_cards pc
        JOIN public.bingo_participants bp ON bp.id = pc.participant_id
        JOIN public.financial_transactions ft
          ON ft.reversed_transaction_id = pc.transaction_id
         AND ft.type = 'refund'
         AND ft.user_id = bp.user_id
        WHERE pc.game_id = $1::integer
      ),
      per_wallet AS (
        SELECT r.user_id,
               COALESCE(SUM(le.amount) FILTER (WHERE w.wallet_type = 'main'), 0)  AS main,
               COALESCE(SUM(le.amount) FILTER (WHERE w.wallet_type = 'play'), 0)  AS play,
               COALESCE(SUM(le.amount) FILTER (WHERE w.wallet_type = 'bonus'), 0) AS bonus,
               COALESCE(SUM(le.amount), 0) AS refunded_total
        FROM refunded r
        JOIN public.ledger_entries le ON le.transaction_id = r.refund_tx_id
        JOIN public.wallets w ON w.id = le.wallet_id AND w.user_id = r.user_id
        GROUP BY r.user_id
      ),
      per_card AS (
        SELECT user_id, COUNT(DISTINCT participant_card_id)::integer AS cards,
               ARRAY_AGG(DISTINCT card_id ORDER BY card_id) AS card_ids
        FROM refunded
        GROUP BY user_id
      )
      SELECT u.id AS user_id, u.telegram_id::text AS telegram_id, COALESCE(u.language, 'en') AS language,
             g.game_code, g.stake_amount, c.cards, c.card_ids,
             p.refunded_total, p.main, p.play, p.bonus
      FROM per_card c
      JOIN per_wallet p ON p.user_id = c.user_id
      JOIN public.users u ON u.id = c.user_id
      JOIN public.bingo_games g ON g.id = $1::integer
      WHERE p.refunded_total > 0
      ORDER BY u.id
      `,
      [game]
    );

    return rows;
  },

  /**
   * Bonus wallet balance vs. the bonus awards that can actually be spent, per user.
   * place_stake() charges the Bonus wallet first and then requires every cent of it to be
   * covered by an ACTIVE, unexpired row in user_bonuses; otherwise it raises
   * "Bonus consumption mismatch" and the whole game cannot be created.
   *
   * @param {number[]} userIds
   * @returns {Promise<Array<{user_id:number,bonus_balance:number,usable:number}>>}
   */
  async getBingoBonusStatus(userIds) {
    const ids = (Array.isArray(userIds) ? userIds : [])
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0);

    if (ids.length === 0) return [];

    const { rows } = await pool.query(
      `
      SELECT
        u.id AS user_id,
        COALESCE(wb.balance, 0)::numeric AS bonus_balance,
        COALESCE(
          (
            SELECT SUM(ub.remaining_amount)
            FROM public.user_bonuses ub
            WHERE ub.user_id = u.id
              AND ub.status = 'active'
              AND ub.remaining_amount > 0
              AND (ub.expires_at IS NULL OR ub.expires_at >= NOW())
          ),
          0
        )::numeric AS usable
      FROM public.users u
      JOIN public.wallets w
        ON w.user_id = u.id
       AND w.wallet_type = 'bonus'
      LEFT JOIN public.wallet_balances wb
        ON wb.wallet_id = w.id
      WHERE u.id = ANY($1::int[])
      `,
      [ids]
    );

    return rows.map((r) => ({
      user_id: Number(r.user_id),
      bonus_balance: Number(r.bonus_balance) || 0,
      usable: Number(r.usable) || 0,
    }));
  },

  /**
   * The wallets the active stake funding policy may charge, in charging order,
   * e.g. ["bonus", "play", "main"]. place_stake() only counts wallets that are in
   * this list, so the game server uses it to decide whether a player can afford a cartela.
   *
   * @returns {Promise<string[]>}
   */
  /**
   * Takes unusable bonus money (completed / expired awards) out of the Bonus wallet.
   * Needs public.expire_bonuses() from forfeit_bonus.sql.
   * @returns {Promise<{forfeited_awards:number,forfeited_total:number,errors:number}>}
   */
  async expireBonuses(limit = 200) {
    const n = Math.max(1, Math.min(1000, Number(limit) || 200));
    const { rows } = await pool.query("SELECT public.expire_bonuses($1::integer) AS result", [n]);
    return rows[0].result;
  },

  async getBingoFundingWallets() {
    const { rows } = await pool.query(
      `
      SELECT w.wallet_type
      FROM public.stake_funding_policy_wallets w
      WHERE w.is_active = TRUE
        AND w.policy_id = (
          SELECT p.id
          FROM public.get_stake_funding_policy(
            (
              SELECT gs.id
              FROM public.game_systems gs
              WHERE gs.code = 'bingo'
                AND gs.status = 'active'
              LIMIT 1
            )
          ) AS p
        )
      ORDER BY w.funding_order
      `
    );

    return rows.map((r) => String(r.wallet_type));
  },

  /**
   * Profile counters, read straight from the game tables. The profile page uses
   * getBingoUserDashboard() first and falls back to these numbers for anything
   * the dashboard does not return.
   *
   * @param {number} userId
   * @returns {Promise<{games:number,wins:number,earning:number,
   *   by_stake:Array<{stake:number,wins:number,win_amount:number}>}>}
   */
  async getBingoProfileStats(userId) {
    const id = toPositiveInteger(userId, "userId");

    const [played, won, byStake, playedByStake] = await Promise.all([
      pool.query(
        `
        SELECT COUNT(DISTINCT bp.game_id)::int AS games
        FROM bingo_participants bp
        JOIN bingo_games g
          ON g.id = bp.game_id
        WHERE bp.user_id = $1
          AND g.status = 'completed'
        `,
        [id]
      ),

      pool.query(
        `
        SELECT
          COUNT(DISTINCT game_id)::int          AS wins,
          COALESCE(SUM(payout), 0)::numeric     AS earning
        FROM bingo_winners
        WHERE user_id = $1
        `,
        [id]
      ),

      pool.query(
        `
        SELECT
          g.stake_amount::numeric                AS stake,
          COUNT(DISTINCT w.game_id)::int         AS wins,
          COALESCE(SUM(w.payout), 0)::numeric    AS win_amount
        FROM bingo_winners w
        JOIN bingo_games g
          ON g.id = w.game_id
        WHERE w.user_id = $1
        GROUP BY g.stake_amount
        ORDER BY g.stake_amount
        `,
        [id]
      ),

      pool.query(
        `
        SELECT g.stake_amount::numeric AS stake, COUNT(DISTINCT bp.game_id)::int AS played
        FROM bingo_participants bp
        JOIN bingo_games g ON g.id = bp.game_id
        WHERE bp.user_id = $1
          AND g.status <> 'cancelled'
        GROUP BY g.stake_amount
        `,
        [id]
      ),
    ]);

    const playedMap = new Map(playedByStake.rows.map((r) => [Number(r.stake), Number(r.played) || 0]));
    const byStakeMap = new Map(byStake.rows.map((r) => [Number(r.stake), r]));
    for (const st of playedMap.keys()) {
      if (!byStakeMap.has(st)) byStakeMap.set(st, { stake: st, wins: 0, win_amount: 0 });
    }

    return {
      games: Number(played.rows[0]?.games) || 0,
      wins: Number(won.rows[0]?.wins) || 0,
      earning: Number(won.rows[0]?.earning) || 0,
      by_stake: [...byStakeMap.values()]
        .map((r) => ({
          stake: Number(r.stake) || 0,
          wins: Number(r.wins) || 0,
          played: playedMap.get(Number(r.stake)) || 0,
          win_amount: Number(r.win_amount) || 0,
        }))
        .sort((a, b) => a.stake - b.stake),
    };
  },

  // bonuses: campaign, why it was given (deposit / games / sign-up), amount, wagering, what is left, status, dates
  async getAdminUserBonuses(userId, page = 1, pageSize = 5) {
    return historyPage(
      `SELECT COUNT(*) AS n FROM user_bonuses b WHERE b.user_id = $1`,
      `
      SELECT b.id, b.awarded_amount, b.status, b.source_type, b.source_id,
             b.wagering_requirement, b.wagering_progress, b.remaining_amount, b.converted_amount,
             b.metadata->>'base_amount' AS base_amount,
             b.metadata->>'deposit_reference' AS deposit_reference,
             b.metadata->>'games_counted' AS games_counted,
             b.metadata->>'window_type' AS window_type,
             COALESCE(c.name, b.metadata->>'bonus_campaign_name') AS campaign_name,
             COALESCE(c.code, b.metadata->>'bonus_campaign_code') AS campaign_code,
             to_char(COALESCE(b.awarded_at, b.created_at) AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI') AS when_text,
             to_char(b.expires_at AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI') AS expires_text,
             to_char(COALESCE(b.completed_at, b.cancelled_at) AT TIME ZONE 'Africa/Addis_Ababa', 'DD Mon YYYY HH24:MI') AS ended_text
      FROM user_bonuses b
      LEFT JOIN bonus_campaigns c ON c.id = b.campaign_id
      WHERE b.user_id = $1
      ORDER BY COALESCE(b.awarded_at, b.created_at) DESC, b.id DESC
      LIMIT $2 OFFSET $3
      `,
      [userId], page, pageSize
    );
  },

  // ============================================================
  // DEPOSIT CHECK (deposit.js): is this receipt number already in the deposits table?
  // ============================================================
  async isReceiptReferenceUsed(reference) {
    const { rowCount } = await pool.query(
      `SELECT id FROM deposits WHERE UPPER(reference) = UPPER($1) LIMIT 1`,
      [reference]
    );
    return rowCount > 0;
  },

  // ============================================================
  // ADMIN RECEIPT LOOKUP (ref_lookup.js)
  // ============================================================

  // every deposit whose reference is exactly this receipt number (any case), newest first, with the full details
  async getReceiptDepositsByReference(reference) {
    const { rows } = await pool.query(
      `${RECEIPT_DEPOSIT_SQL} WHERE UPPER(d.reference) = UPPER($1) ORDER BY d.created_at DESC`,
      [reference]
    );
    return rows;
  },

  // one deposit by deposits.id with the full details
  async getReceiptDepositById(depositId) {
    const { rows } = await pool.query(`${RECEIPT_DEPOSIT_SQL} WHERE d.id = $1`, [depositId]);
    return rows[0] || null;
  },

  // up to 8 deposits whose reference CONTAINS the text (for a partial number)
  async searchDepositsByReferencePart(part, limit = 8) {
    const like = String(part || "").replace(/[\\%_]/g, "\\$&");
    const { rows } = await pool.query(
      `SELECT d.id, d.reference, d.amount, d.status, u.name AS user_name
       FROM deposits d LEFT JOIN users u ON u.id = d.user_id
       WHERE d.reference ILIKE $1
       ORDER BY d.created_at DESC LIMIT $2`,
      ["%" + like + "%", limit]
    );
    return rows;
  },

  // how many deposits use this receipt number (more than 1 should never happen)
  async countDepositsWithReference(reference) {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM deposits WHERE UPPER(reference) = UPPER($1)`,
      [reference || ""]
    );
    return rows[0] ? rows[0].n : 0;
  },

  // completed deposits of one user: count and total
  async getUserCompletedDepositTotals(userId) {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS total FROM deposits WHERE user_id = $1 AND status = 'completed'`,
      [userId]
    );
    return rows[0] || null;
  },

  // ============================================================
  // DATA SERVER (data_server.js): player screens and the admin dashboard
  // ============================================================

  // last 10 finished games a player played and last 10 he won ("Recent games" tabs)
  async getPlayerRecentGames(telegramId) {
    const { rows } = await pool.query(
      `WITH me AS (SELECT id FROM users WHERE telegram_id=$1),
       pl AS (
         SELECT g.game_code, g.stake_amount, bp.amount_won, bp.id
         FROM bingo_participants bp JOIN me ON me.id=bp.user_id
         JOIN bingo_games g ON g.id=bp.game_id AND g.status='completed'
         ORDER BY bp.id DESC LIMIT 10),
       wn AS (
         SELECT g.game_code, g.stake_amount, bp.amount_won, bp.id
         FROM bingo_participants bp JOIN me ON me.id=bp.user_id
         JOIN bingo_games g ON g.id=bp.game_id AND g.status='completed'
         WHERE bp.amount_won>0 AND bp.is_disqualified=FALSE
         ORDER BY bp.id DESC LIMIT 10)
       SELECT 'p' k,* FROM pl UNION ALL SELECT 'w' k,* FROM wn`,
      [telegramId]
    );
    return rows;
  },

  // admin_role of an active, unblocked admin (null when the person is not one)
  async getActiveAdminRoleByTelegramId(telegramId) {
    const { rows } = await pool.query(
      `SELECT admin_role FROM users WHERE telegram_id=$1 AND is_admin=TRUE AND is_active=TRUE AND is_blocked=FALSE LIMIT 1`,
      [telegramId]
    );
    return rows[0] ? rows[0].admin_role : null;
  },

  // true when the person is an active, unblocked MAIN admin right now
  async isActiveMainAdminTelegramId(telegramId) {
    const { rows } = await pool.query(
      `SELECT 1 FROM users WHERE telegram_id=$1 AND is_admin=TRUE AND admin_role='main' AND is_active=TRUE AND is_blocked=FALSE`,
      [telegramId]
    );
    return rows.length > 0;
  },

  // telegram ids of every active MAIN admin (reconciliation alerts)
  async getMainAdminTelegramIds() {
    const { rows } = await pool.query(
      `SELECT telegram_id FROM users WHERE is_admin = TRUE AND admin_role = 'main' AND is_active = TRUE AND is_blocked = FALSE`
    );
    return rows.map((r) => String(r.telegram_id));
  },

  // dashboard Overview tab: today's numbers (in the time zone tz), open items, wallet totals, 14-day series, page crashes
  async getDashboardOverview(tz) {
    await ensureApprovalSchema();
    const T = [tz];
    const t0 = "(date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)";
    const aq = (text, params) => pool.query(text, params).then((r) => r.rows);
    const [dep, wd, games, users, open, liab, series, errs] = await Promise.all([
      aq(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) sum FROM deposits WHERE status='completed' AND created_at>=${t0}`, T),
      aq(`SELECT COUNT(*)::int n, COALESCE(SUM(amount),0) sum FROM withdrawals WHERE status='approved' AND updated_at>=${t0}`, T),
      aq(`SELECT COUNT(*) FILTER (WHERE status='completed')::int played, COUNT(*) FILTER (WHERE status='cancelled')::int cancelled,
                 COALESCE(SUM(gross_pot) FILTER (WHERE status='completed'),0) gross, COALESCE(SUM(commission_amount) FILTER (WHERE status='completed'),0) commission,
                 COALESCE(SUM(prize_pool) FILTER (WHERE status='completed'),0) prizes
          FROM bingo_games WHERE COALESCE(ended_at,created_at)>=${t0}`, T),
      aq(`SELECT COUNT(*)::int n FROM users WHERE created_at>=${t0}`, T),
      aq(`SELECT ((SELECT COUNT(*)::int FROM deposits WHERE status IN ('pending','processing'))
                + (SELECT COUNT(*)::int FROM manual_deposit_requests WHERE status = 'pending')) dep_open,
                 (SELECT COUNT(*)::int FROM withdrawals WHERE status IN ('pending','processing')) wd_open,
                 (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status IN ('pending','processing')) wd_open_sum,
                 (SELECT COUNT(*)::int FROM withdrawals WHERE status IN ('pending','processing') AND needs_review) wd_review,
                 (SELECT COUNT(*)::int FROM bingo_games WHERE status IN ('waiting','selection','playing') AND created_at<now()-interval '20 minutes') stuck`, []),
      aq(`SELECT w.wallet_type, COALESCE(SUM(b.balance),0) sum FROM wallets w JOIN wallet_balances b ON b.wallet_id=w.id GROUP BY 1`, []),
      aq(`SELECT to_char(g.dy,'YYYY-MM-DD') AS day,
            COALESCE((SELECT SUM(amount) FROM deposits WHERE status='completed' AND (created_at AT TIME ZONE $1)::date=g.dy::date),0) deposits,
            COALESCE((SELECT SUM(amount) FROM withdrawals WHERE status='approved' AND (updated_at AT TIME ZONE $1)::date=g.dy::date),0) withdrawals,
            COALESCE((SELECT SUM(commission_amount) FROM bingo_games WHERE status='completed' AND (COALESCE(ended_at,created_at) AT TIME ZONE $1)::date=g.dy::date),0) commission,
            COALESCE((SELECT COUNT(*) FROM bingo_games WHERE status='completed' AND (COALESCE(ended_at,created_at) AT TIME ZONE $1)::date=g.dy::date),0)::int games
          FROM generate_series((now() AT TIME ZONE $1)::date-13,(now() AT TIME ZONE $1)::date,interval '1 day') AS g(dy) ORDER BY g.dy`, T),
      aq(`SELECT COUNT(*)::int n FROM client_errors WHERE at>now()-interval '24 hours'`, []).catch(() => [{ n: null }]),
    ]);
    return { dep, wd, games, users, open, liab, series, errs };
  },

  // dashboard Overview: player totals from the users table
  // active = is_active AND NOT is_blocked; blocked = is_blocked; inactive = not active and not blocked; played7d = joined a game in the last 7 days
  async getDashboardUserTotals() {
    const { rows } = await pool.query(`
      SELECT COUNT(*)::int registered,
             COUNT(*) FILTER (WHERE is_active AND NOT is_blocked)::int active,
             COUNT(*) FILTER (WHERE is_blocked)::int blocked,
             COUNT(*) FILTER (WHERE NOT is_active AND NOT is_blocked)::int inactive,
             (SELECT COUNT(DISTINCT user_id)::int FROM bingo_participants
               WHERE joined_at > now() - interval '7 days' AND status <> 'refunded') played7d
      FROM users`);
    return rows[0];
  },

  // dashboard Queues tab: running games, open withdrawals / deposits, recently flagged withdrawals
  async getDashboardQueues() {
    await ensureApprovalSchema();
    const aq = (text) => pool.query(text).then((r) => r.rows);
    const [live, withdrawals, deposits, flaggedRecent] = await Promise.all([
      aq(`SELECT game_code, status, stake_amount, card_count, gross_pot, created_at, started_at, EXTRACT(EPOCH FROM (now()-created_at))::int age_s,
                 (created_at<now()-interval '20 minutes') stuck
          FROM bingo_games WHERE status IN ('waiting','selection','playing') ORDER BY created_at LIMIT 100`),
      aq(`SELECT w.id, u.name, u.telegram_id, w.amount, w.status, w.account_number, pm.name method, w.needs_review, w.risk_flags, w.created_at, EXTRACT(EPOCH FROM (now()-w.created_at))::int age_s
          FROM withdrawals w JOIN users u ON u.id=w.user_id LEFT JOIN payment_methods pm ON pm.id=w.payment_method_id
          WHERE w.status IN ('pending','processing') ORDER BY w.needs_review DESC, w.created_at LIMIT 100`),
      aq(`SELECT * FROM (
            SELECT d.id, u.name, u.telegram_id, d.amount, d.status, d.reference, d.created_at, EXTRACT(EPOCH FROM (now()-d.created_at))::int age_s
              FROM deposits d JOIN users u ON u.id=d.user_id WHERE d.status IN ('pending','processing')
            UNION ALL
            SELECT r.id, u.name, u.telegram_id, r.amount, 'manual ' || r.status, r.reference, r.created_at, EXTRACT(EPOCH FROM (now()-r.created_at))::int
              FROM manual_deposit_requests r JOIN users u ON u.id=r.user_id WHERE r.status = 'pending'
          ) x ORDER BY x.created_at LIMIT 100`),
      aq(`SELECT w.id, u.name, u.telegram_id, w.amount, w.status, w.risk_flags, w.created_at FROM withdrawals w JOIN users u ON u.id=w.user_id
          WHERE w.needs_review AND w.created_at>now()-interval '7 days' AND w.status NOT IN ('pending','processing') ORDER BY w.created_at DESC LIMIT 30`),
    ]);
    return { live, withdrawals, deposits, flaggedRecent };
  },

  // dashboard Errors tab: page crashes of the last 24 h grouped by message, and the 30 newest
  async getDashboardClientErrors() {
    const aq = (text) => pool.query(text).then((r) => r.rows);
    const [groups, latest] = await Promise.all([
      aq(`SELECT message, kind, COUNT(*)::int n, COUNT(DISTINCT telegram_id)::int users, MAX(at) last_at, MAX(screen) screen FROM client_errors WHERE at>now()-interval '24 hours' GROUP BY 1,2 ORDER BY n DESC LIMIT 30`),
      aq(`SELECT at, kind, message, src, line, telegram_id, screen, lang, version, ua, stack FROM client_errors ORDER BY at DESC LIMIT 30`),
    ]);
    return { groups, latest };
  },

  // dashboard Reconciliation tab: the last run, the last 14 runs, and what the imported provider statement covers
  async getDashboardReconciliation() {
    const aq = (text) => pool.query(text).then((r) => r.rows);
    const [last, runs] = await Promise.all([
      aq(`SELECT id, ran_at, ok, critical, warnings, summary, findings FROM reconciliation_runs ORDER BY ran_at DESC LIMIT 1`),
      aq(`SELECT id, ran_at, ok, critical, warnings FROM reconciliation_runs ORDER BY ran_at DESC LIMIT 14`),
    ]);
    const lines = await aq(`SELECT COUNT(*)::int n, MIN(occurred_at) a, MAX(occurred_at) b FROM provider_statement_lines`);
    return { last: last[0] || null, runs, statement: lines[0] };
  },

  // database name, size in bytes and major version (Backup tab)
  async getDatabaseInfo() {
    const { rows } = await pool.query(
      `SELECT current_database() AS db, pg_database_size(current_database())::bigint AS bytes, current_setting('server_version_num')::int/10000 AS major`
    );
    return rows[0];
  },

  // withdrawal safety settings (single row, id = 1)
  async getWithdrawalSafetySettings() {
    const { rows } = await pool.query(`SELECT * FROM withdrawal_safety_settings WHERE id=1`);
    return rows[0] || null;
  },

  // changes: { column: value }; only the columns listed here can be written
  async updateWithdrawalSafetySettings(changes) {
    const allowed = ["enabled", "daily_limit_amount", "daily_limit_count", "review_threshold",
      "cooldown_after_deposit_min", "min_play_ratio", "block_low_play", "new_account_hours"];
    const sets = [], vals = [];
    for (const [k, v] of Object.entries(changes || {})) {
      if (!allowed.includes(k)) throw new Error("Unknown setting: " + k);
      vals.push(v); sets.push(`${k}=$${vals.length}`);
    }
    if (!sets.length) return;
    await pool.query(`UPDATE withdrawal_safety_settings SET ${sets.join(", ")}, updated_at=now() WHERE id=1`, vals);
  },

  // one line of a payment provider statement; returns false when that line was already imported
  async insertProviderStatementLine(provider, reference, direction, amount, counterparty, occurredAt) {
    const { rowCount } = await pool.query(
      `INSERT INTO provider_statement_lines (provider,reference,direction,amount,counterparty,occurred_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (provider,reference,direction) DO NOTHING`,
      [provider, reference, direction, amount, counterparty, occurredAt]
    );
    return rowCount > 0;
  },

  // ============================================================
  // RECONCILIATION (reconcile.js)
  // ============================================================

  // one check from RECON_CHECKS: { count, sample (up to sampleSize rows) }; params = [from, to] for the provider checks
  async runReconciliationCheck(code, params = [], sampleSize = 10) {
    const c = RECON_CHECKS[code];
    if (!c) throw new Error("Unknown reconciliation check: " + code);
    const count = Number((await pool.query(c.countSql, params)).rows[0]?.n || 0);
    if (!count) return { count: 0, sample: [] };
    const sample = (await pool.query(c.sampleSql + ` LIMIT ${Math.max(1, Math.floor(sampleSize))}`, params)).rows;
    return { count, sample };
  },

  // page crashes of the last 24 h: total and the most frequent messages
  async getReconClientErrors(sampleSize = 10) {
    const n = Number((await pool.query(`SELECT COUNT(*) n FROM client_errors WHERE at > now() - interval '24 hours'`)).rows[0].n);
    const sample = n
      ? (await pool.query(`SELECT message, COUNT(*) n FROM client_errors WHERE at > now() - interval '24 hours' GROUP BY 1 ORDER BY 2 DESC LIMIT ${Math.max(1, Math.floor(sampleSize))}`)).rows
      : [];
    return { n, sample };
  },

  // the period the imported provider statement covers: { a, b, n }
  async getProviderStatementPeriod() {
    const { rows } = await pool.query(`SELECT MIN(occurred_at) a, MAX(occurred_at) b, COUNT(*) n FROM provider_statement_lines`);
    return rows[0];
  },

  // totals for the reconciliation report
  async getReconciliationTotals() {
    const { rows } = await pool.query(`
      SELECT
        (SELECT COALESCE(SUM(balance),0) FROM wallet_balances)                                          AS liabilities,
        (SELECT COALESCE(SUM(amount),0) FROM deposits WHERE status = 'completed')                       AS deposits_total,
        (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status = 'approved')                     AS withdrawals_paid,
        (SELECT COALESCE(SUM(amount),0) FROM withdrawals WHERE status IN ('pending','processing'))      AS withdrawals_open,
        (SELECT COALESCE(SUM(commission_amount),0) FROM bingo_games WHERE status = 'completed')         AS commission_total`);
    return rows[0];
  },

  async saveReconciliationRun(ok, critical, warnings, summary, findings) {
    const { rows } = await pool.query(
      `INSERT INTO reconciliation_runs (ok, critical, warnings, summary, findings) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb) RETURNING id, ran_at`,
      [ok, critical, warnings, JSON.stringify(summary), JSON.stringify(findings)]
    );
    return rows[0];
  },

  async getLastReconciliationRunAt() {
    const { rows } = await pool.query(`SELECT ran_at FROM reconciliation_runs ORDER BY ran_at DESC LIMIT 1`);
    return rows[0] ? rows[0].ran_at : null;
  },

  // the database lock that makes sure only one server instance runs the nightly reconciliation
  async tryReconciliationLock() {
    const { rows } = await pool.query(`SELECT pg_try_advisory_lock(7770001) ok`);
    return Boolean(rows[0].ok);
  },

  async releaseReconciliationLock() {
    await pool.query(`SELECT pg_advisory_unlock(7770001)`);
  },
};
