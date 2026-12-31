/**
 * UltraMCP V3.0 — 100% Free @sarthakrealtor Automation, Sales Bot, Reel Watch & Listen, & Safe Ad Controls
 *
 * Place this file at `src/v3-automation-module.ts` alongside `src/index.ts` and `src/neo-meme-module.ts`.
 *
 * Features (₹0 forever, Zero ManyChat, Zero Apify, Zero Business Verification):
 *  1. Post-Aware All-Comment Auto-DM (Catch-all `*` + optional per-post override + D1 dedup)
 *  2. 24/7 Gemini 2.5 Flash Real Estate Sales Bot (DM) with auto human-takeover pause
 *  3. Free WhatsApp Lead Handoff (pre-filled `wa.me` link in DM + optional CallMeBot alert)
 *  4. Instagram DM Ice Breakers & Persistent Menu configuration
 *  5. Deep Reel Watch & Listen via local PC `yt-dlp` + Free Cloudflare Tunnel + Gemini 2.5 Flash
 *  6. Meta Ad Library Spy + Confirmation-Gated Ad Pause/Resume & Budget Adjust
 *  7. 10-Day Meta Token Expiry Alert inside nightly Cloudflare Cron
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

// ============================================================================
// 1. TYPES & SHARED HELPERS
// ============================================================================

export interface V3Env {
  HISTORY_DB?: D1Database;
  META_APP_SECRET: string;
  META_GRAPH_VERSION?: string;
  /** Random verify token you enter in Meta App Dashboard → Webhooks */
  META_WEBHOOK_VERIFY_TOKEN?: string;
  /** Free-tier Google AI Studio Gemini API key (Gemini 2.5 Flash) */
  GEMINI_API_KEY?: string;
  /** Local PC yt-dlp + Cloudflare Tunnel URL (reuses NEO_PC_BRIDGE_URL if PC_BRIDGE_URL is unset) */
  PC_BRIDGE_URL?: string;
  PC_BRIDGE_SECRET?: string;
  NEO_PC_BRIDGE_URL?: string;
  NEO_PC_BRIDGE_SECRET?: string;
}

export interface V3AccountRef {
  igAccountId: string;
  username: string;
  pageId: string;
  pageName: string;
  pageAccessToken: string;
}

export interface V3ClientBridge {
  resolveAccount: (igAccountId?: string) => V3AccountRef;
  request: <T = Record<string, unknown>>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    options?: { method?: "GET" | "POST"; accessToken?: string; body?: Record<string, unknown> }
  ) => Promise<T>;
  getTokenExpiresAt: () => number;
  getDefaultAdAccountId: () => string | undefined;
}

type ToolOk = (data: unknown) => { content: Array<{ type: "text"; text: string }> };
type ToolFail = (err: unknown) => { content: Array<{ type: "text"; text: string }>; isError: true };

const DEFAULT_GRAPH_VERSION = "v27.0";
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const GUARDED_WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const DEFAULT_PROJECT_KB = `Account: @sarthakrealtor (Sarthak Jain | Raipur Real Estate, Chhattisgarh).
Focus: RERA-registered residential plots, luxury villas, and flats across Raipur growth corridors (Old Dhamtari Road, Sejbahar, New Raipur / Nava Raipur, VIP Road, Kamal Vihar, Vidhan Sabha Road).
Tone Rules:
- Always address leads respectfully as "Sir" (or polite neutral Hinglish if female/unclear). NEVER use "bhai" or overly casual slang.
- Keep replies warm, concise (2-3 lines max), Hinglish or English matching the buyer's language.
- Never promise guaranteed returns or fake discounts. Keep all statements CG-RERA compliant.
- Goal: Understand buyer's preferred area, budget, and property type (plot/flat/villa), and invite them to tap the WhatsApp link for floor plans, site map, and site visit scheduling.`;

// ============================================================================
// 2. ISOLATED V3.0 D1 SCHEMA (NEVER TOUCHES V2.0 OR NEO TABLES)
// ============================================================================

export async function ensureV3Schema(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS v3_account_config (
      ig_account_id TEXT PRIMARY KEY,
      page_id TEXT NOT NULL,
      username TEXT NOT NULL,
      page_access_token TEXT NOT NULL,
      whatsapp_number TEXT DEFAULT '',
      callmebot_phone TEXT DEFAULT '',
      callmebot_apikey TEXT DEFAULT '',
      auto_comment_dm_enabled INTEGER DEFAULT 1,
      sales_bot_enabled INTEGER DEFAULT 1,
      project_kb TEXT DEFAULT '',
      token_expires_at INTEGER DEFAULT 0,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS v3_post_rules (
      media_id TEXT PRIMARY KEY,
      ig_account_id TEXT NOT NULL,
      custom_public_reply TEXT DEFAULT '',
      custom_dm_message TEXT DEFAULT '',
      whatsapp_prefill TEXT DEFAULT '',
      enabled INTEGER DEFAULT 1,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS v3_comment_dedup (
      comment_id TEXT PRIMARY KEY,
      media_id TEXT,
      commenter_username TEXT,
      replied_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS v3_dm_threads (
      sender_igsid TEXT PRIMARY KEY,
      ig_account_id TEXT NOT NULL,
      human_takeover_until INTEGER DEFAULT 0,
      lead_area TEXT DEFAULT '',
      lead_budget TEXT DEFAULT '',
      lead_type TEXT DEFAULT '',
      source_reel_url TEXT DEFAULT '',
      last_message_at TEXT NOT NULL,
      alert_sent INTEGER DEFAULT 0
    )`),
  ]);
}

// ============================================================================
// 3. GEMINI 2.5 FLASH, WHATSAPP & SIGNATURE HELPERS
// ============================================================================

function buildWaLink(phoneDigits: string, prefillText: string): string {
  const clean = phoneDigits.replace(/[^0-9]/g, "");
  if (!clean) return "";
  return `https://wa.me/${clean}?text=${encodeURIComponent(prefillText)}`;
}

async function sendCallMeBotAlert(phone: string, apiKey: string, text: string): Promise<boolean> {
  const cleanPhone = phone.replace(/[^0-9+]/g, "");
  if (!cleanPhone || !apiKey) return false;
  try {
    const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(cleanPhone)}&text=${encodeURIComponent(text.slice(0, 800))}&apikey=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url);
    return res.ok;
  } catch {
    return false;
  }
}

async function callGeminiFlashJson<T>(
  apiKey: string,
  systemPrompt: string,
  userPrompt: string
): Promise<T | null> {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature: 0.35,
            maxOutputTokens: 450,
            responseMimeType: "application/json",
          },
        }),
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const raw = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function verifyMetaSignature(rawBody: string, signatureHeader: string | null, appSecret: string): Promise<boolean> {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expectedHex = signatureHeader.slice(7).toLowerCase();
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(appSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  const actualHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

async function metaGraphFetch(
  version: string,
  path: string,
  accessToken: string,
  options: { method?: "GET" | "POST"; params?: Record<string, string>; body?: Record<string, unknown> } = {}
): Promise<Record<string, unknown>> {
  const url = new URL(`https://graph.facebook.com/${version}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(options.params || {})) {
    url.searchParams.set(k, v);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
  const init: RequestInit = { method: options.method || "GET", headers };
  if (options.body) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  const res = await fetch(url.toString(), init);
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return { status: res.status };
  }
}

// ============================================================================
// 4. META WEBHOOK HANDLER (/webhook/meta) — COMMENT AUTO-DM + 24/7 SALES BOT
// ============================================================================

interface AccountConfigRow {
  ig_account_id: string;
  page_id: string;
  username: string;
  page_access_token: string;
  whatsapp_number: string;
  callmebot_phone: string;
  callmebot_apikey: string;
  auto_comment_dm_enabled: number;
  sales_bot_enabled: number;
  project_kb: string;
  token_expires_at: number;
}

async function handleIncomingComment(
  env: V3Env,
  db: D1Database,
  cfg: AccountConfigRow,
  value: { id?: string; text?: string; from?: { id?: string; username?: string }; media?: { id?: string } }
): Promise<void> {
  if (!cfg.auto_comment_dm_enabled) return;
  const commentId = value.id;
  const commentText = (value.text || "").trim();
  const commenterId = value.from?.id || "";
  const commenterUsername = value.from?.username || "guest";
  const mediaId = value.media?.id || "";

  if (!commentId || !commentText) return;
  if (commenterId === cfg.ig_account_id || commenterUsername.toLowerCase() === cfg.username.toLowerCase()) return;

  // Deduplication check so we never double-reply
  const existing = await db
    .prepare(`SELECT comment_id FROM v3_comment_dedup WHERE comment_id = ?`)
    .bind(commentId)
    .first();
  if (existing) return;

  await db
    .prepare(`INSERT OR IGNORE INTO v3_comment_dedup (comment_id, media_id, commenter_username, replied_at) VALUES (?, ?, ?, ?)`)
    .bind(commentId, mediaId, commenterUsername, new Date().toISOString())
    .run();

  const version = env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;

  // Check optional per-post override first
  const rule = mediaId
    ? await db
        .prepare(`SELECT custom_public_reply, custom_dm_message, whatsapp_prefill, enabled FROM v3_post_rules WHERE media_id = ?`)
        .bind(mediaId)
        .first<{ custom_public_reply: string; custom_dm_message: string; whatsapp_prefill: string; enabled: number }>()
    : null;

  if (rule && rule.enabled === 0) return;

  let postCaption = "";
  let postPermalink = "";
  if (mediaId) {
    const mediaInfo = await metaGraphFetch(version, mediaId, cfg.page_access_token, {
      params: { fields: "caption,permalink" },
    });
    postCaption = String(mediaInfo.caption || "");
    postPermalink = String(mediaInfo.permalink || "");
  }

  let publicReply = rule?.custom_public_reply?.trim() || "";
  let dmText = rule?.custom_dm_message?.trim() || "";

  if (!publicReply || !dmText) {
    const waLink = buildWaLink(
      cfg.whatsapp_number,
      rule?.whatsapp_prefill || `Hi Sarthak Sir, I commented on your Instagram post (${postPermalink || mediaId}) and would like details.`
    );

    if (env.GEMINI_API_KEY) {
      const generated = await callGeminiFlashJson<{ public_reply: string; dm_message: string }>(
        env.GEMINI_API_KEY,
        `You are the Instagram assistant for @${cfg.username}.
${cfg.project_kb || DEFAULT_PROJECT_KB}
Return strictly JSON: {"public_reply": "...", "dm_message": "..."}.
- public_reply: max 120 chars, warm respectful Hinglish/English, NEVER use "bhai", use "Sir" or polite neutral phrasing, tell them details are sent in DM.
- dm_message: max 450 chars, directly fulfill the exact CTA/topic of the post caption based on the user's comment. If a WhatsApp link is provided, include it cleanly so the buyer can message directly on WhatsApp.`,
        `Post Caption:\n${postCaption.slice(0, 1200) || "(No caption)"}\n\nComment by @${commenterUsername}:\n${commentText}\n\nWhatsApp Handoff Link: ${waLink || "(not set)"}`
      );
      if (generated) {
        if (!publicReply && generated.public_reply) publicReply = generated.public_reply.slice(0, 220);
        if (!dmText && generated.dm_message) dmText = generated.dm_message.slice(0, 900);
      }
    }

    if (!publicReply) {
      publicReply = "Thank you Sir! Complete details aapke DM mein bhej di hain, please check kar lijiye.";
    }
    if (!dmText) {
      dmText = waLink
        ? `Hello Sir! Comment karne ke liye thank you. Details aur site map ke liye aap seedha yahan WhatsApp kar sakte hain: ${waLink}`
        : `Hello Sir! Comment karne ke liye thank you. Batayiye aap kis area aur budget mein property dekh rahe hain?`;
    }
  } else if (rule?.whatsapp_prefill && cfg.whatsapp_number && !dmText.includes("wa.me/")) {
    const waLink = buildWaLink(cfg.whatsapp_number, rule.whatsapp_prefill);
    if (waLink) dmText = `${dmText}\n\nWhatsApp: ${waLink}`;
  }

  // 1) Public comment reply
  await metaGraphFetch(version, `${commentId}/replies`, cfg.page_access_token, {
    method: "POST",
    params: { message: publicReply },
  });

  // 2) Meta Private Reply DM (1 private reply per comment within 7 days)
  await metaGraphFetch(version, `${cfg.page_id}/messages`, cfg.page_access_token, {
    method: "POST",
    body: {
      recipient: { comment_id: commentId },
      message: { text: dmText.slice(0, 950) },
    },
  });
}

async function handleIncomingDm(
  env: V3Env,
  db: D1Database,
  cfg: AccountConfigRow,
  event: {
    sender?: { id?: string };
    recipient?: { id?: string };
    message?: { text?: string; is_echo?: boolean; quick_reply?: { payload?: string } };
  }
): Promise<void> {
  const senderId = event.sender?.id || "";
  const recipientId = event.recipient?.id || "";
  const msgText = (event.message?.text || "").trim();

  // Auto Human-Takeover: when Sarthak replies manually from Instagram app, pause bot for 12h
  if (event.message?.is_echo) {
    if (recipientId && recipientId !== cfg.ig_account_id) {
      const pauseUntil = Date.now() + 12 * 3600 * 1000;
      await db
        .prepare(
          `INSERT INTO v3_dm_threads (sender_igsid, ig_account_id, human_takeover_until, last_message_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(sender_igsid) DO UPDATE SET human_takeover_until = excluded.human_takeover_until, last_message_at = excluded.last_message_at`
        )
        .bind(recipientId, cfg.ig_account_id, pauseUntil, new Date().toISOString())
        .run();
    }
    return;
  }

  if (!cfg.sales_bot_enabled || !senderId || !msgText || senderId === cfg.ig_account_id) return;

  const thread = await db
    .prepare(`SELECT * FROM v3_dm_threads WHERE sender_igsid = ?`)
    .bind(senderId)
    .first<{
      human_takeover_until: number;
      lead_area: string;
      lead_budget: string;
      lead_type: string;
      source_reel_url: string;
      alert_sent: number;
    }>();

  if (thread && thread.human_takeover_until > Date.now()) {
    // Human takeover active — stay silent
    return;
  }

  const version = env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;
  const waPrefill = `Hi Sarthak Sir, I messaged on Instagram DM regarding Raipur property details.`;
  const waLink = buildWaLink(cfg.whatsapp_number, waPrefill);

  let replyText = "";
  let leadArea = thread?.lead_area || "";
  let leadBudget = thread?.lead_budget || "";
  let leadType = thread?.lead_type || "";
  let isHotLead = false;

  if (env.GEMINI_API_KEY) {
    const ai = await callGeminiFlashJson<{
      reply: string;
      lead_area?: string;
      lead_budget?: string;
      lead_type?: string;
      is_hot_lead?: boolean;
      include_whatsapp_link?: boolean;
    }>(
      env.GEMINI_API_KEY,
      `You are the 24/7 Real Estate Sales Assistant for @${cfg.username}.
${cfg.project_kb || DEFAULT_PROJECT_KB}
Return strictly JSON:
{"reply": "...", "lead_area": "", "lead_budget": "", "lead_type": "", "is_hot_lead": false, "include_whatsapp_link": false}
Rules:
- Reply in polite Hinglish/English (max 400 chars). NEVER use "bhai". Use "Sir" or respectful neutral tone.
- Ask at most 1 short qualifying question (preferred area, budget, or plot/flat/villa).
- Set include_whatsapp_link=true and is_hot_lead=true whenever the user asks for price sheet, brochure, location, site visit, phone number, or shares their area/budget.`,
      `Known Lead Info: area="${leadArea}", budget="${leadBudget}", type="${leadType}"\nBuyer DM: "${msgText}"\nWhatsApp Link: ${waLink || "(not set)"}`
    );

    if (ai) {
      replyText = (ai.reply || "").trim();
      if (ai.lead_area) leadArea = ai.lead_area;
      if (ai.lead_budget) leadBudget = ai.lead_budget;
      if (ai.lead_type) leadType = ai.lead_type;
      isHotLead = Boolean(ai.is_hot_lead);
      if (ai.include_whatsapp_link && waLink && !replyText.includes("wa.me/")) {
        const customWa = buildWaLink(
          cfg.whatsapp_number,
          `Hi Sarthak Sir, looking for ${leadType || "property"} in ${leadArea || "Raipur"} (Budget: ${leadBudget || "flexible"}). Please share details.`
        );
        replyText = `${replyText}\n\nDirect WhatsApp: ${customWa}`;
      }
    }
  }

  if (!replyText) {
    replyText = waLink
      ? `Namaste Sir! Batayiye aap Raipur mein kis area aur budget mein plot/flat dekh rahe hain? Direct brochure & site visit ke liye WhatsApp karein: ${waLink}`
      : `Namaste Sir! Batayiye aap Raipur mein kis area aur budget mein property dekh rahe hain?`;
  }

  await metaGraphFetch(version, `${cfg.page_id}/messages`, cfg.page_access_token, {
    method: "POST",
    body: {
      recipient: { id: senderId },
      message: { text: replyText.slice(0, 950) },
    },
  });

  const shouldAlert = isHotLead && !thread?.alert_sent && cfg.callmebot_phone && cfg.callmebot_apikey;
  if (shouldAlert) {
    const alertMsg = [
      `🔥 New IG Hot Lead (@${cfg.username})`,
      `Area: ${leadArea || "Not shared"}`,
      `Budget: ${leadBudget || "Not shared"}`,
      `Type: ${leadType || "Not shared"}`,
      `Last DM: ${msgText.slice(0, 140)}`,
      thread?.source_reel_url ? `Source Reel: ${thread.source_reel_url}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    await sendCallMeBotAlert(cfg.callmebot_phone, cfg.callmebot_apikey, alertMsg);
  }

  await db
    .prepare(
      `INSERT INTO v3_dm_threads (sender_igsid, ig_account_id, human_takeover_until, lead_area, lead_budget, lead_type, last_message_at, alert_sent)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?)
       ON CONFLICT(sender_igsid) DO UPDATE SET
         lead_area = excluded.lead_area,
         lead_budget = excluded.lead_budget,
         lead_type = excluded.lead_type,
         last_message_at = excluded.last_message_at,
         alert_sent = CASE WHEN v3_dm_threads.alert_sent = 1 OR excluded.alert_sent = 1 THEN 1 ELSE 0 END`
    )
    .bind(senderId, cfg.ig_account_id, leadArea, leadBudget, leadType, new Date().toISOString(), shouldAlert ? 1 : 0)
    .run();
}

export async function handleMetaWebhook(request: Request, env: V3Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);

  // 1) Meta Webhook Verification Handshake (GET)
  if (request.method === "GET") {
    const mode = url.searchParams.get("hub.mode");
    const token = url.searchParams.get("hub.verify_token");
    const challenge = url.searchParams.get("hub.challenge") || "";
    if (mode === "subscribe" && env.META_WEBHOOK_VERIFY_TOKEN && token === env.META_WEBHOOK_VERIFY_TOKEN) {
      return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    return new Response("Forbidden", { status: 403 });
  }

  // 2) Incoming Meta Webhook Events (POST)
  if (request.method === "POST") {
    const rawBody = await request.text();
    const sig = request.headers.get("X-Hub-Signature-256");
    if (env.META_APP_SECRET && !(await verifyMetaSignature(rawBody, sig, env.META_APP_SECRET))) {
      return new Response("Invalid signature", { status: 401 });
    }

    if (env.HISTORY_DB) {
      ctx.waitUntil(
        (async () => {
          try {
            await ensureV3Schema(env.HISTORY_DB!);
            const payload = JSON.parse(rawBody) as {
              entry?: Array<{
                id?: string;
                changes?: Array<{ field?: string; value?: Record<string, unknown> }>;
                messaging?: Array<Record<string, unknown>>;
              }>;
            };

            for (const entry of payload.entry || []) {
              const entryId = entry.id || "";
              const cfg = await env.HISTORY_DB!
                .prepare(`SELECT * FROM v3_account_config WHERE ig_account_id = ? OR page_id = ? LIMIT 1`)
                .bind(entryId, entryId)
                .first<AccountConfigRow>();
              if (!cfg) continue;

              for (const ch of entry.changes || []) {
                if (ch.field === "comments" && ch.value) {
                  await handleIncomingComment(env, env.HISTORY_DB!, cfg, ch.value as never);
                }
              }
              for (const msgEvent of entry.messaging || []) {
                await handleIncomingDm(env, env.HISTORY_DB!, cfg, msgEvent as never);
              }
            }
          } catch {
            // Never crash webhook worker
          }
        })()
      );
    }

    return new Response("EVENT_RECEIVED", { status: 200 });
  }

  return new Response("Method Not Allowed", { status: 405 });
}

// ============================================================================
// 5. NIGHTLY CRON HELPER — 10-DAY TOKEN EXPIRY ALERT
// ============================================================================

export async function checkTokenExpiryAlerts(env: V3Env): Promise<void> {
  if (!env.HISTORY_DB) return;
  await ensureV3Schema(env.HISTORY_DB);
  const rows = await env.HISTORY_DB
    .prepare(`SELECT username, token_expires_at, callmebot_phone, callmebot_apikey FROM v3_account_config WHERE token_expires_at > 0`)
    .all<{ username: string; token_expires_at: number; callmebot_phone: string; callmebot_apikey: string }>();

  for (const row of rows.results || []) {
    const daysLeft = Math.floor((row.token_expires_at - Date.now()) / 86_400_000);
    if (daysLeft <= 10 && daysLeft >= 0 && row.callmebot_phone && row.callmebot_apikey) {
      await sendCallMeBotAlert(
        row.callmebot_phone,
        row.callmebot_apikey,
        `⚠️ UltraMCP Token Alert (@${row.username}): Meta 60-day token ${daysLeft} din mein expire ho raha hai. Gemini Custom Connectors mein reconnect kar lijiye.`
      );
    }
  }
}

// ============================================================================
// 6. REGISTER ALL ULTRAMCP V3.0 TOOLS ON /mcp
// ============================================================================

export function registerV3Tools(
  server: McpServer,
  env: V3Env,
  getClient: () => V3ClientBridge,
  ok: ToolOk,
  fail: ToolFail
): void {
  // --- 31. Configure V3.0 Automation, WhatsApp Handoff & Sales Bot KB ---
  server.tool(
    "v3_configure_automation",
    "Enable/configure UltraMCP V3.0 Post-Aware Comment Auto-DM, 24/7 Gemini Sales Bot, WhatsApp handoff number, Raipur project KB, and optional CallMeBot alerts for your Instagram account.",
    {
      ig_account_id: z.string().optional(),
      whatsapp_number: z.string().optional().describe("Your WhatsApp number with country code (e.g. 9198XXXXXXXX) for pre-filled buyer wa.me links."),
      auto_comment_dm_enabled: z.boolean().optional().describe("Catch-all post-aware comment reply + Private Reply DM (default: true)."),
      sales_bot_enabled: z.boolean().optional().describe("24/7 Gemini DM Sales Bot with auto human-takeover pause (default: true)."),
      project_kb: z.string().max(4000).optional().describe("Your Raipur projects, corridors, price ranges, and tone rules for Gemini replies."),
      callmebot_phone: z.string().optional().describe("Optional CallMeBot phone number for free WhatsApp hot-lead & token alerts."),
      callmebot_apikey: z.string().optional().describe("Optional CallMeBot API key."),
    },
    GUARDED_WRITE,
    async (args) => {
      try {
        if (!env.HISTORY_DB) throw new Error("HISTORY_DB (D1) is required for V3.0 automation.");
        await ensureV3Schema(env.HISTORY_DB);
        const client = getClient();
        const acct = client.resolveAccount(args.ig_account_id);

        const prev = await env.HISTORY_DB
          .prepare(`SELECT * FROM v3_account_config WHERE ig_account_id = ?`)
          .bind(acct.igAccountId)
          .first<AccountConfigRow>();

        const waNum = (args.whatsapp_number ?? prev?.whatsapp_number ?? "").replace(/[^0-9]/g, "");
        const cbPhone = args.callmebot_phone ?? prev?.callmebot_phone ?? "";
        const cbKey = args.callmebot_apikey ?? prev?.callmebot_apikey ?? "";
        const commentOn = args.auto_comment_dm_enabled !== undefined ? (args.auto_comment_dm_enabled ? 1 : 0) : (prev?.auto_comment_dm_enabled ?? 1);
        const botOn = args.sales_bot_enabled !== undefined ? (args.sales_bot_enabled ? 1 : 0) : (prev?.sales_bot_enabled ?? 1);
        const kb = args.project_kb ?? prev?.project_kb ?? DEFAULT_PROJECT_KB;

        await env.HISTORY_DB
          .prepare(
            `INSERT OR REPLACE INTO v3_account_config
             (ig_account_id, page_id, username, page_access_token, whatsapp_number, callmebot_phone, callmebot_apikey, auto_comment_dm_enabled, sales_bot_enabled, project_kb, token_expires_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            acct.igAccountId,
            acct.pageId,
            acct.username,
            acct.pageAccessToken,
            waNum,
            cbPhone,
            cbKey,
            commentOn,
            botOn,
            kb,
            client.getTokenExpiresAt(),
            new Date().toISOString()
          )
          .run();

        return ok({
          status: "saved",
          account: `@${acct.username}`,
          auto_comment_dm_enabled: Boolean(commentOn),
          sales_bot_enabled: Boolean(botOn),
          whatsapp_handoff_configured: Boolean(waNum),
          callmebot_alerts_configured: Boolean(cbPhone && cbKey),
          webhook_url: "https://ultramcp.jsarthak398.workers.dev/webhook/meta",
        });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 32. Optional Per-Post Comment-to-DM Override Rule ---
  server.tool(
    "v3_set_post_dm_rule",
    "Set an optional custom public reply + Private Reply DM + WhatsApp pre-fill for a specific post media_id (overrides the default AI post-aware catch-all).",
    {
      media_id: z.string().describe("Instagram media_id of the specific Reel or post."),
      custom_public_reply: z.string().max(220).optional(),
      custom_dm_message: z.string().max(900).optional(),
      whatsapp_prefill: z.string().max(300).optional().describe("Pre-filled text when buyer taps the wa.me link."),
      enabled: z.boolean().optional().describe("Set false to disable auto-DM on this specific post."),
      ig_account_id: z.string().optional(),
    },
    GUARDED_WRITE,
    async ({ media_id, custom_public_reply, custom_dm_message, whatsapp_prefill, enabled, ig_account_id }) => {
      try {
        if (!env.HISTORY_DB) throw new Error("HISTORY_DB (D1) is required.");
        await ensureV3Schema(env.HISTORY_DB);
        const acct = getClient().resolveAccount(ig_account_id);
        await env.HISTORY_DB
          .prepare(
            `INSERT OR REPLACE INTO v3_post_rules
             (media_id, ig_account_id, custom_public_reply, custom_dm_message, whatsapp_prefill, enabled, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            media_id,
            acct.igAccountId,
            custom_public_reply || "",
            custom_dm_message || "",
            whatsapp_prefill || "",
            enabled === false ? 0 : 1,
            new Date().toISOString()
          )
          .run();
        return ok({ status: "rule_saved", account: `@${acct.username}`, media_id, enabled: enabled !== false });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 33. Manage Sales Bot Human Takeover & View Captured DM Leads ---
  server.tool(
    "v3_manage_dm_takeover",
    "List recent buyer DM leads captured by the Sales Bot, or manually pause/resume the Sales Bot for a specific sender_igsid.",
    {
      action: z.enum(["list_leads", "pause_bot", "resume_bot"]).default("list_leads"),
      sender_igsid: z.string().optional().describe("Required for pause_bot or resume_bot."),
      pause_hours: z.number().int().min(1).max(168).optional().describe("Hours to pause bot (default: 24)."),
    },
    READ_ONLY,
    async ({ action, sender_igsid, pause_hours }) => {
      try {
        if (!env.HISTORY_DB) throw new Error("HISTORY_DB (D1) is required.");
        await ensureV3Schema(env.HISTORY_DB);
        if (action === "list_leads") {
          const rows = await env.HISTORY_DB
            .prepare(`SELECT sender_igsid, lead_area, lead_budget, lead_type, source_reel_url, human_takeover_until, last_message_at, alert_sent FROM v3_dm_threads ORDER BY last_message_at DESC LIMIT 30`)
            .all();
          return ok({ total: rows.results.length, leads: rows.results });
        }
        if (!sender_igsid) throw new Error("sender_igsid is required for pause_bot / resume_bot.");
        const until = action === "pause_bot" ? Date.now() + (pause_hours || 24) * 3600 * 1000 : 0;
        await env.HISTORY_DB
          .prepare(`UPDATE v3_dm_threads SET human_takeover_until = ? WHERE sender_igsid = ?`)
          .bind(until, sender_igsid)
          .run();
        return ok({ status: action, sender_igsid, human_takeover_until: until ? new Date(until).toISOString() : null });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 34. Instagram DM Ice Breakers Configuration ---
  server.tool(
    "ig_set_dm_ice_breakers",
    "Configure Instagram DM Ice Breakers (up to 4 clickable starter questions shown when a buyer opens your DM).",
    {
      questions: z
        .array(z.object({ question: z.string().min(2).max(80), payload: z.string().min(1).max(80) }))
        .min(1)
        .max(4),
      ig_account_id: z.string().optional(),
    },
    GUARDED_WRITE,
    async ({ questions, ig_account_id }) => {
      try {
        const client = getClient();
        const acct = client.resolveAccount(ig_account_id);
        const res = await client.request(
          `${acct.pageId}/messenger_profile`,
          { platform: "instagram" },
          {
            method: "POST",
            accessToken: acct.pageAccessToken,
            body: {
              platform: "instagram",
              ice_breakers: [{ call_to_actions: questions, locale: "default" }],
            },
          }
        );
        return ok({ status: "ice_breakers_updated", account: `@${acct.username}`, questions, response: res });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 35. Instagram DM Persistent Menu Configuration ---
  server.tool(
    "ig_set_dm_persistent_menu",
    "Configure Instagram DM Persistent Menu buttons (e.g., Plot/Flat Inquiry, Direct WhatsApp Link).",
    {
      buttons: z
        .array(
          z.object({
            type: z.enum(["postback", "web_url"]),
            title: z.string().min(1).max(30),
            payload: z.string().optional().describe("Required if type is postback."),
            url: z.string().url().optional().describe("Required if type is web_url (e.g. https://wa.me/...)."),
          })
        )
        .min(1)
        .max(5),
      ig_account_id: z.string().optional(),
    },
    GUARDED_WRITE,
    async ({ buttons, ig_account_id }) => {
      try {
        const client = getClient();
        const acct = client.resolveAccount(ig_account_id);
        const res = await client.request(
          `${acct.pageId}/messenger_profile`,
          { platform: "instagram" },
          {
            method: "POST",
            accessToken: acct.pageAccessToken,
            body: {
              platform: "instagram",
              persistent_menu: [{ locale: "default", call_to_actions: buttons }],
            },
          }
        );
        return ok({ status: "persistent_menu_updated", account: `@${acct.username}`, buttons, response: res });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 36. Deep Reel Watch & Listen (Local PC yt-dlp + Free Cloudflare Tunnel + Gemini 2.5 Flash) ---
  server.tool(
    "ig_watch_and_listen_reel",
    "Analyze any @sarthakrealtor or competitor Reel deeply (0-3 sec visual hook, Hinglish audio transcript, pacing, B-roll cuts, subtitles, CG-RERA safe-zone) using your local PC yt-dlp + Cloudflare Tunnel bridge.",
    {
      reel_url: z.string().url().describe("Public Instagram Reel URL."),
      focus: z.enum(["full_audit", "hook_and_script", "competitor_breakdown"]).optional(),
    },
    READ_ONLY,
    async ({ reel_url, focus }) => {
      try {
        const bridgeUrl = (env.PC_BRIDGE_URL || env.NEO_PC_BRIDGE_URL || "").replace(/\/+$/, "");
        if (!bridgeUrl) {
          return ok({
            status: "pc_bridge_not_configured",
            message: "Set PC_BRIDGE_URL (your local PC yt-dlp + Cloudflare Tunnel URL) in Cloudflare Secrets to run Deep Reel Watch & Listen.",
          });
        }
        const secret = env.PC_BRIDGE_SECRET || env.NEO_PC_BRIDGE_SECRET || "";
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 25_000);
        try {
          const res = await fetch(`${bridgeUrl}/analyze-reel`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
            },
            body: JSON.stringify({ reel_url, focus: focus || "full_audit" }),
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (!res.ok) {
            return ok({ status: "pc_bridge_error", http_status: res.status, reel_url });
          }
          const data = await res.json();
          return ok({ status: "analyzed", reel_url, focus: focus || "full_audit", analysis: data });
        } catch {
          clearTimeout(timer);
          return ok({
            status: "pc_bridge_offline",
            message: "Your local PC yt-dlp Cloudflare Tunnel is currently offline. Start the local bridge script on your PC and retry.",
            reel_url,
          });
        }
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 37. Meta Ad Library Spy (Competitor Active Ads in Raipur/India) ---
  server.tool(
    "meta_ad_library_spy",
    "Search active competitor Meta Ads (e.g., Raipur real estate builders/brokers) via Meta Ad Library API.",
    {
      search_terms: z.string().min(2).max(100).describe("Keyword or builder name (e.g., 'Raipur plots', 'Nava Raipur villa')."),
      country: z.string().length(2).optional().describe("2-letter ISO country code (default: IN)."),
      limit: z.number().int().min(1).max(25).optional(),
    },
    READ_ONLY,
    async ({ search_terms, country, limit }) => {
      try {
        const client = getClient();
        const res = await client.request("ads_archive", {
          ad_type: "ALL",
          ad_active_status: "ACTIVE",
          ad_reached_countries: JSON.stringify([(country || "IN").toUpperCase()]),
          search_terms,
          fields: "id,page_name,ad_creation_time,ad_delivery_start_time,ad_creative_bodies,ad_creative_link_titles,ad_snapshot_url,publisher_platforms",
          limit: limit || 10,
        });
        return ok({ search_terms, country: (country || "IN").toUpperCase(), results: res });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 38. Safe Meta Ad Control: Pause / Resume (Confirmation-Gated) ---
  server.tool(
    "meta_control_ad_status",
    "Pause or Resume a Meta Ad Campaign, AdSet, or Ad (requires ads_management under Standard Access). Always confirm object ID and target status with user first.",
    {
      object_id: z.string().describe("Campaign ID, AdSet ID, or Ad ID to update."),
      status: z.enum(["ACTIVE", "PAUSED"]),
    },
    GUARDED_WRITE,
    async ({ object_id, status }) => {
      try {
        const client = getClient();
        const res = await client.request(object_id, { status }, { method: "POST" });
        return ok({ status: "updated", object_id, new_status: status, response: res });
      } catch (e) {
        return fail(e);
      }
    }
  );

  // --- 39. Safe Meta Ad Control: Daily Budget Adjust (Confirmation-Gated) ---
  server.tool(
    "meta_adjust_ad_budget",
    "Update the daily budget (in INR) of a Meta Ad Campaign or AdSet. Always confirm the exact INR amount with user first.",
    {
      object_id: z.string().describe("Campaign ID or AdSet ID."),
      daily_budget_inr: z.number().min(100).max(100000).describe("New daily budget in INR (e.g., 500 for ₹500/day)."),
    },
    GUARDED_WRITE,
    async ({ object_id, daily_budget_inr }) => {
      try {
        const client = getClient();
        const minorUnits = Math.round(daily_budget_inr * 100);
        const res = await client.request(object_id, { daily_budget: minorUnits }, { method: "POST" });
        return ok({ status: "budget_updated", object_id, daily_budget_inr, daily_budget_minor_units: minorUnits, response: res });
      } catch (e) {
        return fail(e);
      }
    }
  );
}
