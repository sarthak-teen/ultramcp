/**
 * UltraMCP v3.0 — Ultimate 100% Free Multi-User Team Instagram + Ads + Automation MCP Server
 * + Isolated Read-Only NEO Meme & Trend Module (/neo-mcp & /neo/*)
 *
 * Stack: Cloudflare Workers (Free) + OAuth 2.1 + KV (Free) + D1 SQLite (Free) + Cron (Free) + Meta Graph/Marketing API v27.0
 *
 * Place these 3 files in `src/` on GitHub:
 *  - src/index.ts (this file)
 *  - src/v3-automation-module.ts (V3.0 Comment Auto-DM, 24/7 Sales Bot, WhatsApp handoff, DM config, Reel Watch & Listen, Safe Ad Controls)
 *  - src/neo-meme-module.ts (100% isolated READ-ONLY NEO Island Meme & Trend module)
 */

import OAuthProvider, { type AuthRequest, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { handleNeoRequest, type NeoEnv } from "./neo-meme-module";
import {
  checkTokenExpiryAlerts,
  handleMetaWebhook,
  registerV3Tools,
  type V3Env,
} from "./v3-automation-module";

// ============================================================================
// 1. TYPES & CONSTANTS
// ============================================================================

export interface Env extends NeoEnv, V3Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  /** Optional free Cloudflare D1 database for infinite history (bypasses Meta's 24h Story & 90d insight limits) */
  HISTORY_DB?: D1Database;
  META_APP_ID: string;
  META_APP_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  META_GRAPH_VERSION?: string;
}

export interface LinkedInstagramAccount {
  igAccountId: string;
  username: string;
  name?: string;
  profilePictureUrl?: string;
  followersCount?: number;
  mediaCount?: number;
  pageId: string;
  pageName: string;
  pageAccessToken: string;
}

export interface LinkedAdAccount {
  adAccountId: string; // e.g., act_123456
  name: string;
  currency?: string;
  accountStatus?: number;
}

export interface UserAuthProps extends Record<string, unknown> {
  metaUserId: string;
  metaUserName: string;
  userAccessToken: string;
  tokenExpiresAt: number;
  accounts: LinkedInstagramAccount[];
  adAccounts: LinkedAdAccount[];
  defaultIgAccountId: string;
}

interface MediaItem {
  id: string;
  caption?: string;
  media_type: string;
  media_product_type?: string;
  timestamp: string;
  permalink?: string;
  thumbnail_url?: string;
  media_url?: string;
  like_count?: number;
  comments_count?: number;
  username?: string;
  children?: { data: Array<{ id: string; media_type: string; media_url?: string }> };
}

interface StoredOAuthState {
  oauthReqInfo: AuthRequest;
  createdAt: number;
}

const DEFAULT_GRAPH_VERSION = "v27.0";
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const GUARDED_WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

// In Meta App Standard Access / Development Mode, own + Tester accounts get full access for ₹0 (zero Business Verification).
const META_OAUTH_SCOPES = [
  "instagram_basic",
  "instagram_manage_insights",
  "instagram_manage_comments",
  "instagram_manage_messages",
  "instagram_content_publish",
  "pages_show_list",
  "pages_read_engagement",
  "business_management",
  "ads_read",
  "ads_management",
].join(",");

// ============================================================================
// 2. META GRAPH & MARKETING API v27.0 CLIENT
// ============================================================================

class MetaApiError extends Error {
  status: number;
  code?: number;
  constructor(message: string, status: number, code?: number) {
    super(message);
    this.name = "MetaApiError";
    this.status = status;
    this.code = code;
  }
}

class MetaGraphClient {
  private readonly version: string;
  private readonly props: UserAuthProps;

  constructor(props: UserAuthProps, graphVersion?: string) {
    this.props = props;
    this.version = graphVersion || DEFAULT_GRAPH_VERSION;
  }

  get baseUrl(): string {
    return `https://graph.facebook.com/${this.version}`;
  }

  resolveAccount(igAccountId?: string): LinkedInstagramAccount {
    if (!this.props.accounts?.length) {
      throw new MetaApiError(
        "No Instagram Business or Creator account linked to your Facebook login. Link your Professional account to a Facebook Page and reconnect in Gemini.",
        400
      );
    }
    if (!igAccountId) {
      return (
        this.props.accounts.find((a) => a.igAccountId === this.props.defaultIgAccountId) ||
        this.props.accounts[0]
      );
    }
    const clean = igAccountId.replace(/^@/, "").toLowerCase();
    const match = this.props.accounts.find(
      (a) =>
        a.igAccountId === igAccountId ||
        a.username.toLowerCase() === clean ||
        a.pageName.toLowerCase() === clean
    );
    if (!match) {
      const available = this.props.accounts.map((a) => `@${a.username} (${a.igAccountId})`).join(", ");
      throw new MetaApiError(`Account "${igAccountId}" not found. Available: ${available}`, 404);
    }
    return match;
  }

  checkTokenHealth(): { valid: boolean; daysRemaining: number; warning?: string } {
    const msLeft = (this.props.tokenExpiresAt || 0) - Date.now();
    const daysRemaining = Math.max(0, Math.floor(msLeft / 86_400_000));
    if (msLeft <= 0) {
      return {
        valid: false,
        daysRemaining: 0,
        warning: "Your 60-day Meta token expired. Disconnect and reconnect this MCP app in Gemini.",
      };
    }
    if (daysRemaining <= 10) {
      return {
        valid: true,
        daysRemaining,
        warning: `Your Meta token expires in ${daysRemaining} days. Reconnect soon to refresh.`,
      };
    }
    return { valid: true, daysRemaining };
  }

  async request<T = Record<string, unknown>>(
    path: string,
    params: Record<string, string | number | boolean | undefined> = {},
    options: { method?: "GET" | "POST"; accessToken?: string; body?: Record<string, unknown> } = {}
  ): Promise<T> {
    const method = options.method || "GET";
    const token = options.accessToken || this.props.userAccessToken;
    const url = new URL(path.startsWith("http") ? path : `${this.baseUrl}/${path.replace(/^\//, "")}`);

    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    const init: RequestInit = { method, headers };
    if (method === "POST" && options.body) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }

    const res = await fetch(url.toString(), init);
    const text = await res.text();
    let json: Record<string, unknown>;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new MetaApiError(`Non-JSON response from Meta API (HTTP ${res.status})`, res.status);
    }

    if (!res.ok || json.error) {
      const err = (json.error as Record<string, unknown>) || {};
      const safeMsg = String(err.message || `Meta API HTTP ${res.status}`).replace(
        /EAA[A-Za-z0-9]+/g,
        "[REDACTED_TOKEN]"
      );
      throw new MetaApiError(safeMsg, res.status, typeof err.code === "number" ? err.code : undefined);
    }
    return json as T;
  }

  async paginate<T = Record<string, unknown>>(
    path: string,
    params: Record<string, string | number | undefined>,
    maxItems = 50,
    accessToken?: string
  ): Promise<T[]> {
    const items: T[] = [];
    let nextUrl: string | undefined;
    let first = true;

    while (items.length < maxItems) {
      const res: { data?: T[]; paging?: { next?: string } } = first
        ? await this.request(path, { ...params, limit: Math.min(50, maxItems - items.length) }, { accessToken })
        : await this.request(nextUrl!, {}, { accessToken });
      first = false;
      if (Array.isArray(res.data)) items.push(...res.data);
      if (!res.paging?.next || !res.data?.length) break;
      nextUrl = res.paging.next;
    }
    return items.slice(0, maxItems);
  }

  async getMediaInsightsSafe(
    mediaId: string,
    mediaType: string,
    mediaProductType?: string,
    accessToken?: string
  ): Promise<{ metrics: Record<string, number>; warnings: string[] }> {
    const isReel = mediaProductType === "REELS" || mediaType === "VIDEO";
    const isStory = mediaProductType === "STORY";
    const metrics: Record<string, number> = {};
    const warnings: string[] = [];

    const coreBatch = isStory
      ? ["views", "reach", "replies", "shares", "navigation", "total_interactions"]
      : ["views", "reach", "saved", "shares", "likes", "comments", "total_interactions"];

    try {
      const res = await this.request<{ data?: Array<{ name: string; values?: Array<{ value: number }> }> }>(
        `${mediaId}/insights`,
        { metric: coreBatch.join(",") },
        { accessToken }
      );
      for (const item of res.data || []) {
        const val = item.values?.[0]?.value;
        if (typeof val === "number") metrics[item.name] = val;
      }
    } catch (err) {
      try {
        const fallbackMetrics = isStory ? "views,reach,replies" : "views,reach,saved,shares";
        const res = await this.request<{ data?: Array<{ name: string; values?: Array<{ value: number }> }> }>(
          `${mediaId}/insights`,
          { metric: fallbackMetrics },
          { accessToken }
        );
        for (const item of res.data || []) {
          const val = item.values?.[0]?.value;
          if (typeof val === "number") metrics[item.name] = val;
        }
      } catch {
        warnings.push(`core_insights: ${err instanceof Error ? err.message : "unavailable"}`);
      }
    }

    if (isReel) {
      try {
        const res = await this.request<{ data?: Array<{ name: string; values?: Array<{ value: number }> }> }>(
          `${mediaId}/insights`,
          { metric: "ig_reels_avg_watch_time,ig_reels_video_view_total_time" },
          { accessToken }
        );
        for (const item of res.data || []) {
          const val = item.values?.[0]?.value;
          if (typeof val === "number") metrics[item.name] = val;
        }
      } catch {
        // Non-fatal
      }
    } else if (isStory) {
      try {
        const res = await this.request<{ data?: Array<{ name: string; values?: Array<{ value: number }> }> }>(
          `${mediaId}/insights`,
          { metric: "link_clicks" },
          { accessToken }
        );
        const val = res.data?.[0]?.values?.[0]?.value;
        if (typeof val === "number") metrics.link_clicks = val;
      } catch {
        // Non-fatal
      }
    }

    return { metrics, warnings };
  }

  static buildDateChunks(sinceIso: string, untilIso: string, chunkDays = 28) {
    const startMs = Date.parse(sinceIso);
    const endMs = Date.parse(untilIso);
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs >= endMs) {
      throw new MetaApiError("Invalid date range. Use YYYY-MM-DD with since < until.", 400);
    }
    const chunks: Array<{ since: number; until: number; label: string }> = [];
    const stepMs = chunkDays * 86_400_000;
    for (let cursor = startMs; cursor < endMs; cursor += stepMs) {
      const next = Math.min(cursor + stepMs, endMs);
      chunks.push({
        since: Math.floor(cursor / 1000),
        until: Math.floor(next / 1000),
        label: `${new Date(cursor).toISOString().slice(0, 10)} to ${new Date(next).toISOString().slice(0, 10)}`,
      });
    }
    return chunks;
  }
}

function extractHashtags(caption?: string): string[] {
  if (!caption) return [];
  return Array.from(new Set((caption.match(/#[A-Za-z0-9_\u0900-\u097F]+/g) || []).map((h) => h.toLowerCase())));
}

function extractHookLine(caption?: string): string {
  if (!caption) return "";
  return (caption.split(/\r?\n/).find((l) => l.trim().length > 0) || "").trim().slice(0, 160);
}

function computeRates(metrics: Record<string, number>, media?: Partial<MediaItem>) {
  const reach = metrics.reach || metrics.viewers || 0;
  const views = metrics.views || 0;
  const likes = metrics.likes ?? media?.like_count ?? 0;
  const comments = metrics.comments ?? media?.comments_count ?? 0;
  const saved = metrics.saved || 0;
  const shares = metrics.shares || 0;
  const total = metrics.total_interactions ?? likes + comments + saved + shares;
  const pct = (n: number, d: number) => (d > 0 ? Number(((n / d) * 100).toFixed(2)) : 0);
  return {
    engagement_rate_by_reach_pct: pct(total, reach),
    save_rate_pct: pct(saved, reach),
    share_rate_pct: pct(shares, reach),
    views_to_reach_ratio: reach > 0 ? Number((views / reach).toFixed(2)) : 0,
  };
}

// ============================================================================
// 3. OPTIONAL FREE D1 INFINITE HISTORY HELPERS (BYPASSES 24h STORY & 90d LIMIT)
// ============================================================================

async function ensureD1Schema(db: D1Database) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS account_snapshots (
      snapshot_date TEXT NOT NULL,
      ig_account_id TEXT NOT NULL,
      username TEXT NOT NULL,
      followers_count INTEGER,
      media_count INTEGER,
      views_24h INTEGER,
      reach_24h INTEGER,
      PRIMARY KEY (snapshot_date, ig_account_id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS story_archive (
      story_id TEXT PRIMARY KEY,
      ig_account_id TEXT NOT NULL,
      username TEXT NOT NULL,
      posted_at TEXT,
      captured_at TEXT NOT NULL,
      media_type TEXT,
      permalink TEXT,
      views INTEGER,
      reach INTEGER,
      replies INTEGER,
      shares INTEGER,
      link_clicks INTEGER
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS cron_accounts (
      ig_account_id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      page_access_token TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
  ]);
}

async function captureAccountSnapshot(
  db: D1Database,
  acct: LinkedInstagramAccount,
  client: MetaGraphClient
): Promise<{ date: string; followers: number; stories_archived: number }> {
  await ensureD1Schema(db);
  const today = new Date().toISOString().slice(0, 10);

  const profile = await client.request<{ followers_count?: number; media_count?: number }>(
    acct.igAccountId,
    { fields: "followers_count,media_count" },
    { accessToken: acct.pageAccessToken }
  );

  await db
    .prepare(
      `INSERT OR REPLACE INTO cron_accounts (ig_account_id, username, page_access_token, updated_at) VALUES (?, ?, ?, ?)`
    )
    .bind(acct.igAccountId, acct.username, acct.pageAccessToken, new Date().toISOString())
    .run();

  await db
    .prepare(
      `INSERT OR REPLACE INTO account_snapshots (snapshot_date, ig_account_id, username, followers_count, media_count, views_24h, reach_24h)
       VALUES (?, ?, ?, ?, ?, NULL, NULL)`
    )
    .bind(today, acct.igAccountId, acct.username, profile.followers_count ?? 0, profile.media_count ?? 0)
    .run();

  let archived = 0;
  try {
    const stories = await client.paginate<MediaItem>(
      `${acct.igAccountId}/stories`,
      { fields: "id,media_type,timestamp,permalink" },
      10,
      acct.pageAccessToken
    );
    for (const s of stories) {
      const { metrics } = await client.getMediaInsightsSafe(s.id, s.media_type, "STORY", acct.pageAccessToken);
      await db
        .prepare(
          `INSERT OR REPLACE INTO story_archive
           (story_id, ig_account_id, username, posted_at, captured_at, media_type, permalink, views, reach, replies, shares, link_clicks)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          s.id,
          acct.igAccountId,
          acct.username,
          s.timestamp,
          new Date().toISOString(),
          s.media_type,
          s.permalink || "",
          metrics.views ?? 0,
          metrics.reach ?? 0,
          metrics.replies ?? 0,
          metrics.shares ?? 0,
          metrics.link_clicks ?? 0
        )
        .run();
      archived++;
    }
  } catch {
    // Non-fatal
  }

  return { date: today, followers: profile.followers_count ?? 0, stories_archived: archived };
}

// ============================================================================
// 4. MULTI-USER META OAUTH 2.1 HANDLER
// ============================================================================

function renderHtml(title: string, bodyHtml: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${title}</title>
<style>:root{--bg:#0b0f19;--card:#131a2a;--text:#f3f4f6;--muted:#9ca3af;--a1:#833ab4;--a2:#e1306c}*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:radial-gradient(circle at top right,#1e1b4b,var(--bg) 60%);color:var(--text);min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}.card{width:100%;max-width:480px;background:var(--card);border:1px solid rgba(255,255,255,.08);border-radius:18px;padding:32px;box-shadow:0 24px 60px rgba(0,0,0,.45)}.badge{display:inline-block;font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;padding:5px 10px;border-radius:999px;background:rgba(225,48,108,.16);color:#f472b6;margin-bottom:14px}h1{margin:0 0 10px;font-size:24px}p{margin:0 0 18px;color:var(--muted);font-size:14.5px;line-height:1.55}ul{margin:0 0 24px;padding-left:18px;color:#d1d5db;font-size:14px;line-height:1.7}.btn{display:block;width:100%;text-align:center;text-decoration:none;font-size:15px;font-weight:600;color:#fff;padding:14px 20px;border-radius:12px;background:linear-gradient(135deg,var(--a1),var(--a2))}code{background:rgba(255,255,255,.08);padding:2px 6px;border-radius:6px;font-size:13px;color:#f9a8d4}.note{margin-top:16px;font-size:12.5px;color:var(--muted);text-align:center}</style></head>
<body><div class="card">${bodyHtml}</div></body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function exchangeMetaCode(code: string, redirectUri: string, env: Env) {
  const v = env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;
  const shortUrl = new URL(`https://graph.facebook.com/${v}/oauth/access_token`);
  shortUrl.searchParams.set("client_id", env.META_APP_ID);
  shortUrl.searchParams.set("client_secret", env.META_APP_SECRET);
  shortUrl.searchParams.set("redirect_uri", redirectUri);
  shortUrl.searchParams.set("code", code);

  const shortRes = await fetch(shortUrl.toString());
  const shortJson = (await shortRes.json()) as { access_token?: string; expires_in?: number; error?: { message?: string } };
  if (!shortRes.ok || !shortJson.access_token) {
    throw new Error(shortJson.error?.message || "Failed to exchange Meta OAuth code.");
  }

  const longUrl = new URL(`https://graph.facebook.com/${v}/oauth/access_token`);
  longUrl.searchParams.set("grant_type", "fb_exchange_token");
  longUrl.searchParams.set("client_id", env.META_APP_ID);
  longUrl.searchParams.set("client_secret", env.META_APP_SECRET);
  longUrl.searchParams.set("fb_exchange_token", shortJson.access_token);

  const longRes = await fetch(longUrl.toString());
  const longJson = (await longRes.json()) as { access_token?: string; expires_in?: number };
  if (longRes.ok && longJson.access_token) {
    return { accessToken: longJson.access_token, expiresInSec: longJson.expires_in || 60 * 86_400 };
  }
  return { accessToken: shortJson.access_token, expiresInSec: shortJson.expires_in || 3600 };
}

async function discoverAccounts(userAccessToken: string, version: string) {
  const headers = { Authorization: `Bearer ${userAccessToken}` };
  const [meRes, pagesRes, adsRes] = await Promise.all([
    fetch(`https://graph.facebook.com/${version}/me?fields=id,name`, { headers }),
    fetch(
      `https://graph.facebook.com/${version}/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name,profile_picture_url,followers_count,media_count}&limit=100`,
      { headers }
    ),
    fetch(`https://graph.facebook.com/${version}/me/adaccounts?fields=id,name,currency,account_status&limit=50`, { headers }),
  ]);

  const me = (await meRes.json()) as { id?: string; name?: string; error?: { message?: string } };
  if (!meRes.ok || !me.id) throw new Error(me.error?.message || "Could not fetch Meta user profile.");

  const pagesJson = (await pagesRes.json()) as {
    data?: Array<{
      id: string;
      name: string;
      access_token: string;
      instagram_business_account?: {
        id: string;
        username: string;
        name?: string;
        profile_picture_url?: string;
        followers_count?: number;
        media_count?: number;
      };
    }>;
  };

  const accounts: LinkedInstagramAccount[] = [];
  for (const page of pagesJson.data || []) {
    const ig = page.instagram_business_account;
    if (ig?.id) {
      accounts.push({
        igAccountId: ig.id,
        username: ig.username || ig.id,
        name: ig.name,
        profilePictureUrl: ig.profile_picture_url,
        followersCount: ig.followers_count,
        mediaCount: ig.media_count,
        pageId: page.id,
        pageName: page.name,
        pageAccessToken: page.access_token,
      });
    }
  }

  const adAccounts: LinkedAdAccount[] = [];
  if (adsRes.ok) {
    const adsJson = (await adsRes.json()) as {
      data?: Array<{ id: string; name?: string; currency?: string; account_status?: number }>;
    };
    for (const a of adsJson.data || []) {
      adAccounts.push({ adAccountId: a.id, name: a.name || a.id, currency: a.currency, accountStatus: a.account_status });
    }
  }

  return { metaUserId: me.id, metaUserName: me.name || "Meta User", accounts, adAccounts };
}

const MetaOAuthHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const version = env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;

    if (url.pathname === "/" || url.pathname === "/health") {
      return renderHtml(
        "UltraMCP v3.0",
        `<span class="badge">Team Edition · 100% Free · v3.0</span>
         <h1>UltraMCP for Gemini</h1>
         <p>Multi-user Instagram + Meta Ads + V3.0 Automation MCP server with per-user OAuth 2.1 isolation and infinite D1 history.</p>
         <ul>
           <li><strong>MCP URL:</strong> <code>${url.origin}/mcp</code></li>
           <li><strong>Meta Webhook:</strong> <code>${url.origin}/webhook/meta</code></li>
           <li><strong>Capabilities:</strong> 39 tools (30 V2.0 Analytics/Ads + 9 V3.0 Auto-DM, Sales Bot, Reel Watch & Listen, Safe Ad Controls)</li>
           <li><strong>D1 Infinite History:</strong> ${env.HISTORY_DB ? "Enabled" : "Optional (not bound yet)"}</li>
         </ul>
         <p class="note">Paste the MCP URL into Gemini Custom Connectors → + Custom → Sign in with your own Facebook/Instagram account.</p>`
      );
    }

    if (url.pathname === "/authorize") {
      const oauthReqInfo = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      if (!oauthReqInfo.clientId) {
        return renderHtml("Invalid Request", "<h1>Invalid OAuth Request</h1><p>Missing client_id.</p>", 400);
      }
      const stateId = crypto.randomUUID();
      await env.OAUTH_KV.put(
        `oauth_state:${stateId}`,
        JSON.stringify({ oauthReqInfo, createdAt: Date.now() } satisfies StoredOAuthState),
        { expirationTtl: 600 }
      );
      const loginUrl = new URL(`https://www.facebook.com/${version}/dialog/oauth`);
      loginUrl.searchParams.set("client_id", env.META_APP_ID);
      loginUrl.searchParams.set("redirect_uri", `${url.origin}/callback`);
      loginUrl.searchParams.set("state", stateId);
      loginUrl.searchParams.set("scope", META_OAUTH_SCOPES);
      loginUrl.searchParams.set("response_type", "code");

      return renderHtml(
        "Connect Instagram to Gemini",
        `<span class="badge">UltraMCP v3.0 · Team OAuth</span>
         <h1>Connect Your Instagram Account</h1>
         <p>Sign in with your Facebook account linked to your Instagram Business or Creator profiles. Only <strong>your own</strong> accounts will be accessible in your Gemini chats.</p>
         <ul>
           <li>v27.0 Insights (views, viewers, follower vs non-follower, demographics)</li>
           <li>Reels, Posts, Carousels, Stories, Comments, DMs & Paid Ads</li>
           <li>V3.0 Post-Aware Comment Auto-DM, 24/7 Sales Bot & Safe Ad Controls</li>
         </ul>
         <a class="btn" href="${loginUrl.toString()}">Continue with Facebook / Instagram</a>
         <p class="note">Encrypted per-user session · Revoke anytime in Gemini Connected Apps</p>`
      );
    }

    if (url.pathname === "/callback") {
      const error = url.searchParams.get("error");
      if (error) {
        return renderHtml("Login Cancelled", `<h1>Login Cancelled</h1><p>${url.searchParams.get("error_description") || error}</p>`, 400);
      }
      const code = url.searchParams.get("code");
      const stateId = url.searchParams.get("state");
      if (!code || !stateId) {
        return renderHtml("Missing Params", "<h1>Missing OAuth Parameters</h1><p>Please retry from Gemini.</p>", 400);
      }
      const raw = await env.OAUTH_KV.get(`oauth_state:${stateId}`);
      if (!raw) {
        return renderHtml("Expired", "<h1>Session Expired</h1><p>Please restart the connection from Gemini.</p>", 400);
      }
      await env.OAUTH_KV.delete(`oauth_state:${stateId}`);
      const { oauthReqInfo } = JSON.parse(raw) as StoredOAuthState;

      try {
        const { accessToken, expiresInSec } = await exchangeMetaCode(code, `${url.origin}/callback`, env);
        const { metaUserId, metaUserName, accounts, adAccounts } = await discoverAccounts(accessToken, version);
        if (!accounts.length) {
          return renderHtml(
            "No Instagram Business Account Found",
            `<h1>No Linked Instagram Professional Account</h1>
             <p>Signed in as <strong>${metaUserName}</strong>, but 0 Instagram Business/Creator accounts were found on your Facebook Pages. Switch to a Professional account, link it to a Facebook Page, and retry.</p>`,
            400
          );
        }

        const props: UserAuthProps = {
          metaUserId,
          metaUserName,
          userAccessToken: accessToken,
          tokenExpiresAt: Date.now() + expiresInSec * 1000,
          accounts,
          adAccounts,
          defaultIgAccountId: accounts[0].igAccountId,
        };

        if (env.HISTORY_DB) {
          try {
            await ensureD1Schema(env.HISTORY_DB);
            const now = new Date().toISOString();
            for (const a of accounts) {
              await env.HISTORY_DB.prepare(
                `INSERT OR REPLACE INTO cron_accounts (ig_account_id, username, page_access_token, updated_at) VALUES (?, ?, ?, ?)`
              )
                .bind(a.igAccountId, a.username, a.pageAccessToken, now)
                .run();
            }
          } catch {
            // Non-blocking
          }
        }

        const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
          request: oauthReqInfo,
          userId: metaUserId,
          metadata: { label: `${metaUserName} (@${accounts[0].username}${accounts.length > 1 ? ` +${accounts.length - 1}` : ""})` },
          scope: oauthReqInfo.scope,
          props,
        });
        return Response.redirect(redirectTo, 302);
      } catch (err) {
        return renderHtml("Error", `<h1>Connection Failed</h1><p>${err instanceof Error ? err.message : String(err)}</p>`, 500);
      }
    }

    return new Response("Not Found", { status: 404 });
  },
};

// ============================================================================
// 5. MCP SERVER — 30 V2.0 TOOLS (UNTOUCHED) + 9 V3.0 TOOLS + 5 PROMPTS
// ============================================================================

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (err: unknown) => ({
  isError: true as const,
  content: [{ type: "text" as const, text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }, null, 2) }],
});

function createInstagramMcpServer(env: Env, props?: UserAuthProps): McpServer {
  const server = new McpServer({ name: "UltraMCP v3.0", version: "3.0.0" });
  const getClient = () => {
    if (!props) throw new Error("Not authenticated. Please reconnect in Gemini.");
    return new MetaGraphClient(props, env.META_GRAPH_VERSION);
  };

  // --- 1–3: MULTI-ACCOUNT & PORTFOLIO COMMAND CENTER ---

  server.tool("ig_list_accounts", "List all connected Instagram Business/Creator accounts, linked Meta Ad accounts, D1 history status, and 60-day token health.", {}, READ_ONLY, async () => {
    try {
      const client = getClient();
      return ok({
        logged_in_as: props!.metaUserName,
        token_health: client.checkTokenHealth(),
        d1_infinite_history_enabled: Boolean(env.HISTORY_DB),
        default_ig_account_id: props!.defaultIgAccountId,
        instagram_accounts: props!.accounts.map((a) => ({
          ig_account_id: a.igAccountId,
          username: a.username,
          name: a.name,
          followers_count: a.followersCount,
          media_count: a.mediaCount,
          linked_facebook_page: a.pageName,
        })),
        ad_accounts: props!.adAccounts || [],
      });
    } catch (e) { return fail(e); }
  });

  server.tool(
    "ig_portfolio_morning_brief",
    "One-shot command center across ALL connected Instagram accounts (ideal for teams managing 6+ accounts): live followers, media count, latest post performance, and recent caption hook for every account.",
    { max_accounts: z.number().int().min(1).max(15).optional() },
    READ_ONLY,
    async ({ max_accounts }) => {
      try {
        const client = getClient();
        const targets = props!.accounts.slice(0, max_accounts || 10);
        const rows = await Promise.all(
          targets.map(async (acct) => {
            try {
              const [profile, latest] = await Promise.all([
                client.request<{ followers_count?: number; media_count?: number; username: string }>(
                  acct.igAccountId,
                  { fields: "username,followers_count,media_count" },
                  { accessToken: acct.pageAccessToken }
                ),
                client.paginate<MediaItem>(
                  `${acct.igAccountId}/media`,
                  { fields: "id,caption,media_type,media_product_type,timestamp,like_count,comments_count,permalink" },
                  1,
                  acct.pageAccessToken
                ),
              ]);
              const last = latest[0];
              return {
                username: `@${profile.username}`,
                ig_account_id: acct.igAccountId,
                followers_count: profile.followers_count ?? 0,
                media_count: profile.media_count ?? 0,
                latest_post: last
                  ? {
                      format: last.media_product_type === "REELS" ? "REEL" : last.media_type,
                      timestamp: last.timestamp,
                      hook: extractHookLine(last.caption),
                      likes: last.like_count ?? 0,
                      comments: last.comments_count ?? 0,
                      permalink: last.permalink,
                    }
                  : null,
              };
            } catch (err) {
              return { username: `@${acct.username}`, error: err instanceof Error ? err.message : "unavailable" };
            }
          })
        );
        return ok({ accounts_checked: rows.length, portfolio: rows });
      } catch (e) { return fail(e); }
    }
  );

  server.tool("ig_get_profile", "Get live profile metadata (bio, website, followers, follows, media count).", { ig_account_id: z.string().optional() }, READ_ONLY, async ({ ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const profile = await client.request(acct.igAccountId, { fields: "id,username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url" }, { accessToken: acct.pageAccessToken });
      return ok({ account: `@${acct.username}`, profile, token_health: client.checkTokenHealth() });
    } catch (e) { return fail(e); }
  });

  // --- 4–6: v27.0 ACCOUNT INSIGHTS, FOLLOWER SPLIT & DEMOGRAPHICS ---

  server.tool(
    "ig_get_account_insights",
    "Get v27.0 account-level metrics (views, total_views, viewers, reach, accounts_engaged, total_interactions, profile_views, website_clicks, active_follower_count, follows_and_unfollows) with auto 28-day chunking.",
    {
      ig_account_id: z.string().optional(),
      since: z.string().optional().describe("YYYY-MM-DD (default: 28 days ago)"),
      until: z.string().optional().describe("YYYY-MM-DD (default: today)"),
      metrics: z.array(z.string()).optional(),
    },
    READ_ONLY,
    async ({ ig_account_id, since, until, metrics }) => {
      try {
        const client = getClient();
        const acct = client.resolveAccount(ig_account_id);
        const untilDate = until || new Date().toISOString().slice(0, 10);
        const sinceDate = since || new Date(Date.now() - 28 * 86_400_000).toISOString().slice(0, 10);
        const list = metrics?.length
          ? metrics
          : ["views", "total_views", "viewers", "reach", "accounts_engaged", "total_interactions", "profile_views", "website_clicks", "active_follower_count", "follows_and_unfollows"];
        const chunks = MetaGraphClient.buildDateChunks(sinceDate, untilDate, 28).slice(0, 3);
        const results = [];
        for (const c of chunks) {
          const data: Record<string, unknown> = {};
          const warnings: string[] = [];
          for (const m of list) {
            try {
              const r = await client.request<{ data?: Array<{ total_value?: { value?: number }; values?: unknown }> }>(
                `${acct.igAccountId}/insights`,
                { metric: m, period: "day", metric_type: "total_value", since: c.since, until: c.until },
                { accessToken: acct.pageAccessToken }
              );
              data[m] = r.data?.[0]?.total_value?.value ?? r.data?.[0]?.values ?? null;
            } catch (err) {
              warnings.push(`${m}: ${err instanceof Error ? err.message : "unavailable"}`);
            }
          }
          results.push({ window: c.label, metrics: data, warnings: warnings.length ? warnings : undefined });
        }
        return ok({ account: `@${acct.username}`, date_range: `${sinceDate} to ${untilDate}`, chunks: results });
      } catch (e) { return fail(e); }
    }
  );

  server.tool(
    "ig_get_follower_vs_nonfollower_split",
    "Diagnose viral reach by splitting total_interactions by follow_type (FOLLOWER vs NON_FOLLOWER) and media_product_type (REEL, POST, STORY, AD).",
    {
      ig_account_id: z.string().optional(),
      days: z.number().int().min(1).max(28).optional().describe("Lookback days (default: 28, max: 28)."),
    },
    READ_ONLY,
    async ({ ig_account_id, days }) => {
      try {
        const client = getClient();
        const acct = client.resolveAccount(ig_account_id);
        const until = Math.floor(Date.now() / 1000);
        const since = until - (days || 28) * 86_400;
        const res = await client.request(
          `${acct.igAccountId}/insights`,
          {
            metric: "total_interactions",
            period: "day",
            metric_type: "total_value",
            breakdown: "follow_type,media_product_type",
            since,
            until,
          },
          { accessToken: acct.pageAccessToken }
        );
        return ok({ account: `@${acct.username}`, days: days || 28, breakdown: res });
      } catch (e) { return fail(e); }
    }
  );

  server.tool(
    "ig_get_audience_demographics",
    "Get v27.0 follower_demographics_percentage (city, country, age, gender — NO invalid timeframe bug) plus online_followers (last 30d best posting hours). Requires 100+ followers.",
    { ig_account_id: z.string().optional() },
    READ_ONLY,
    async ({ ig_account_id }) => {
      try {
        const client = getClient();
        const acct = client.resolveAccount(ig_account_id);
        const demographics: Record<string, unknown> = {};
        const warnings: string[] = [];
        for (const breakdown of ["city", "country", "age", "gender"]) {
          try {
            demographics[breakdown] = await client.request(
              `${acct.igAccountId}/insights`,
              { metric: "follower_demographics_percentage", period: "lifetime", metric_type: "total_value", breakdown },
              { accessToken: acct.pageAccessToken }
            );
          } catch (err) {
            warnings.push(`${breakdown}: ${err instanceof Error ? err.message : "unavailable"}`);
          }
        }
        let online_followers: unknown = null;
        try {
          online_followers = await client.request(`${acct.igAccountId}/insights`, { metric: "online_followers", period: "lifetime" }, { accessToken: acct.pageAccessToken });
        } catch (err) {
          warnings.push(`online_followers: ${err instanceof Error ? err.message : "unavailable"}`);
        }
        return ok({ account: `@${acct.username}`, demographics, online_followers, warnings: warnings.length ? warnings : undefined });
      } catch (e) { return fail(e); }
    }
  );

  // --- 7–11: CONTENT LIBRARY, STORIES & LIVE ---

  server.tool(
    "ig_list_media",
    "List recent Posts, Reels, and Carousels with hook lines, hashtags, likes, comments, and permalinks.",
    {
      ig_account_id: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      media_type_filter: z.enum(["ALL", "REELS", "CAROUSEL_ALBUM", "IMAGE", "VIDEO"]).optional(),
    },
    READ_ONLY,
    async ({ ig_account_id, limit, media_type_filter }) => {
      try {
        const client = getClient();
        const acct = client.resolveAccount(ig_account_id);
        const items = await client.paginate<MediaItem>(`${acct.igAccountId}/media`, { fields: "id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count,thumbnail_url" }, limit || 25, acct.pageAccessToken);
        const f = media_type_filter || "ALL";
        const filtered = f === "ALL" ? items : items.filter((m) => (f === "REELS" ? m.media_product_type === "REELS" : m.media_type === f));
        return ok({
          account: `@${acct.username}`,
          count: filtered.length,
          media: filtered.map((m) => ({
            id: m.id,
            format: m.media_product_type === "REELS" ? "REEL" : m.media_type,
            timestamp: m.timestamp,
            hook_line: extractHookLine(m.caption),
            caption: m.caption || "",
            hashtags: extractHashtags(m.caption),
            like_count: m.like_count ?? 0,
            comments_count: m.comments_count ?? 0,
            permalink: m.permalink,
            thumbnail_url: m.thumbnail_url || null,
          })),
        });
      } catch (e) { return fail(e); }
    }
  );

  server.tool("ig_get_media_details", "Get full metadata and carousel children for a Media ID (handles Meta's licensed-audio missing media_url gracefully).", { media_id: z.string(), ig_account_id: z.string().optional() }, READ_ONLY, async ({ media_id, ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const details = await client.request<MediaItem>(media_id, { fields: "id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count,media_url,thumbnail_url,children{id,media_type,media_url}" }, { accessToken: acct.pageAccessToken });
      return ok({ ...details, media_url_note: details.media_url ? undefined : "Meta omits media_url for videos with licensed audio or downloads disabled; use permalink/thumbnail_url." });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_get_media_insights", "Get v27.0 Post/Reel insights (views, reach, saved, shares, watch time) + computed engagement, save, and share rates.", { media_id: z.string(), ig_account_id: z.string().optional() }, READ_ONLY, async ({ media_id, ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const media = await client.request<MediaItem>(media_id, { fields: "id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count" }, { accessToken: acct.pageAccessToken });
      const { metrics, warnings } = await client.getMediaInsightsSafe(media_id, media.media_type, media.media_product_type, acct.pageAccessToken);
      return ok({ media: { id: media.id, format: media.media_product_type === "REELS" ? "REEL" : media.media_type, timestamp: media.timestamp, hook_line: extractHookLine(media.caption), permalink: media.permalink }, metrics, computed_rates: computeRates(metrics, media), warnings: warnings.length ? warnings : undefined });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_get_stories", "Get all active (24h) Stories with v27.0 insights including views, reach, replies, shares, navigation, and link_clicks.", { ig_account_id: z.string().optional() }, READ_ONLY, async ({ ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const stories = await client.paginate<MediaItem>(`${acct.igAccountId}/stories`, { fields: "id,media_type,timestamp,permalink,caption" }, 15, acct.pageAccessToken);
      const enriched = await Promise.all(stories.map(async (s) => ({ ...s, insights: (await client.getMediaInsightsSafe(s.id, s.media_type, "STORY", acct.pageAccessToken)).metrics })));
      return ok({ account: `@${acct.username}`, active_stories_count: enriched.length, stories: enriched });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_get_live_media", "Check active Instagram Live broadcasts.", { ig_account_id: z.string().optional() }, READ_ONLY, async ({ ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      return ok(await client.request(`${acct.igAccountId}/live_media`, { fields: "id,media_type,timestamp,permalink" }, { accessToken: acct.pageAccessToken }));
    } catch (e) { return fail(e); }
  });

  // --- 12–15: COMMENTS, TAGS & DMs ---

  server.tool("ig_get_media_comments", "Fetch comments and replies on a Post or Reel.", { media_id: z.string(), ig_account_id: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }, READ_ONLY, async ({ media_id, ig_account_id, limit }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const comments = await client.paginate(`${media_id}/comments`, { fields: "id,text,username,timestamp,like_count,hidden,replies{id,text,username,timestamp,like_count}" }, limit || 50, acct.pageAccessToken);
      return ok({ media_id, comments_count: comments.length, comments });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_get_tagged_and_mentions", "Fetch posts where your account is tagged (UGC, collabs).", { ig_account_id: z.string().optional(), limit: z.number().int().min(1).max(50).optional() }, READ_ONLY, async ({ ig_account_id, limit }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const tagged = await client.paginate(`${acct.igAccountId}/tags`, { fields: "id,caption,media_type,timestamp,permalink,username,like_count,comments_count" }, limit || 20, acct.pageAccessToken);
      return ok({ account: `@${acct.username}`, tagged_count: tagged.length, tagged_media: tagged });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_list_dm_conversations", "List Instagram DM conversations for lead triage and inbox analysis.", { ig_account_id: z.string().optional(), limit: z.number().int().min(1).max(50).optional() }, READ_ONLY, async ({ ig_account_id, limit }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const conversations = await client.paginate(`${acct.pageId}/conversations`, { platform: "instagram", fields: "id,updated_time,participants,messages.limit(1){id,message,from,created_time}" }, limit || 20, acct.pageAccessToken);
      return ok({ account: `@${acct.username}`, conversations_count: conversations.length, conversations });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_get_dm_messages", "Read message history inside a specific Instagram DM conversation.", { conversation_id: z.string(), ig_account_id: z.string().optional(), limit: z.number().int().min(1).max(50).optional() }, READ_ONLY, async ({ conversation_id, ig_account_id, limit }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const messages = await client.paginate(`${conversation_id}/messages`, { fields: "id,message,from,to,created_time" }, limit || 25, acct.pageAccessToken);
      return ok({ conversation_id, messages_count: messages.length, messages });
    } catch (e) { return fail(e); }
  });

  // --- 16–18: COMPETITOR & HASHTAG INTELLIGENCE ---

  server.tool("ig_competitor_lookup", "Inspect any public Business/Creator competitor (bio, followers, recent posts, captions, avg likes/comments, est engagement rate).", { competitor_username: z.string(), ig_account_id: z.string().optional(), posts_limit: z.number().int().min(1).max(25).optional() }, READ_ONLY, async ({ competitor_username, ig_account_id, posts_limit }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const handle = competitor_username.replace(/^@/, "").trim();
      const n = posts_limit || 15;
      const res = await client.request<{ business_discovery?: { username: string; name?: string; biography?: string; website?: string; followers_count?: number; follows_count?: number; media_count?: number; media?: { data?: MediaItem[] } } }>(
        acct.igAccountId,
        { fields: `business_discovery.username(${handle}){username,name,biography,website,followers_count,follows_count,media_count,media.limit(${n}){id,caption,media_type,timestamp,permalink,like_count,comments_count}}` },
        { accessToken: acct.pageAccessToken }
      );
      const bd = res.business_discovery;
      if (!bd) throw new Error(`No business_discovery data for @${handle}. Ensure it is a public Business/Creator account.`);
      const posts = bd.media?.data || [];
      const avgLikes = posts.length ? Number((posts.reduce((s, p) => s + (p.like_count || 0), 0) / posts.length).toFixed(1)) : 0;
      const avgComments = posts.length ? Number((posts.reduce((s, p) => s + (p.comments_count || 0), 0) / posts.length).toFixed(1)) : 0;
      const estEr = bd.followers_count && posts.length ? Number((((avgLikes + avgComments) / bd.followers_count) * 100).toFixed(2)) : 0;
      return ok({
        competitor: { username: bd.username, name: bd.name, biography: bd.biography, website: bd.website, followers_count: bd.followers_count, follows_count: bd.follows_count, media_count: bd.media_count },
        summary_metrics: { posts_analyzed: posts.length, avg_likes: avgLikes, avg_comments: avgComments, estimated_engagement_rate_pct: estEr },
        recent_posts: posts.map((p) => ({ id: p.id, media_type: p.media_type, timestamp: p.timestamp, hook_line: extractHookLine(p.caption), hashtags: extractHashtags(p.caption), like_count: p.like_count ?? 0, comments_count: p.comments_count ?? 0, permalink: p.permalink })),
      });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_competitor_benchmark", "Compare your Instagram side-by-side against 1–3 public Business/Creator competitors.", { competitor_usernames: z.array(z.string()).min(1).max(3), ig_account_id: z.string().optional() }, READ_ONLY, async ({ competitor_usernames, ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const [myProfile, myPosts] = await Promise.all([
        client.request<{ username: string; followers_count?: number; media_count?: number }>(acct.igAccountId, { fields: "username,followers_count,media_count" }, { accessToken: acct.pageAccessToken }),
        client.paginate<MediaItem>(`${acct.igAccountId}/media`, { fields: "like_count,comments_count" }, 15, acct.pageAccessToken),
      ]);
      const summarize = (u: string, f: number, mc: number, ps: MediaItem[]) => {
        const al = ps.length ? Number((ps.reduce((s, p) => s + (p.like_count || 0), 0) / ps.length).toFixed(1)) : 0;
        const ac = ps.length ? Number((ps.reduce((s, p) => s + (p.comments_count || 0), 0) / ps.length).toFixed(1)) : 0;
        return { username: `@${u}`, followers_count: f, total_posts: mc, avg_likes: al, avg_comments: ac, estimated_engagement_rate_pct: f > 0 ? Number((((al + ac) / f) * 100).toFixed(2)) : 0 };
      };
      const rows: Array<Record<string, unknown>> = [summarize(myProfile.username, myProfile.followers_count || 0, myProfile.media_count || 0, myPosts)];
      for (const raw of competitor_usernames) {
        const h = raw.replace(/^@/, "").trim();
        try {
          const r = await client.request<{ business_discovery?: { username: string; followers_count?: number; media_count?: number; media?: { data?: MediaItem[] } } }>(acct.igAccountId, { fields: `business_discovery.username(${h}){username,followers_count,media_count,media.limit(15){like_count,comments_count}}` }, { accessToken: acct.pageAccessToken });
          if (r.business_discovery) rows.push(summarize(r.business_discovery.username, r.business_discovery.followers_count || 0, r.business_discovery.media_count || 0, r.business_discovery.media?.data || []));
        } catch (err) { rows.push({ username: `@${h}`, error: err instanceof Error ? err.message : "unavailable" }); }
      }
      return ok({ benchmark: rows });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_hashtag_research", "Inspect top or recent media for a hashtag (Meta quota: 30 unique hashtags per 7 days).", { hashtag: z.string(), ig_account_id: z.string().optional(), mode: z.enum(["top_media", "recent_media"]).optional() }, READ_ONLY, async ({ hashtag, ig_account_id, mode }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const tag = hashtag.replace(/^#/, "").trim().toLowerCase();
      const s = await client.request<{ data?: Array<{ id: string }> }>("ig_hashtag_search", { user_id: acct.igAccountId, q: tag }, { accessToken: acct.pageAccessToken });
      const tagId = s.data?.[0]?.id;
      if (!tagId) throw new Error(`Hashtag #${tag} not found.`);
      const edge = mode || "top_media";
      const media = await client.paginate<MediaItem>(`${tagId}/${edge}`, { user_id: acct.igAccountId, fields: "id,caption,media_type,timestamp,permalink,like_count,comments_count" }, 20, acct.pageAccessToken);
      return ok({ hashtag: `#${tag}`, mode: edge, posts_count: media.length, posts: media.map((m) => ({ id: m.id, media_type: m.media_type, timestamp: m.timestamp, hook_line: extractHookLine(m.caption), like_count: m.like_count ?? 0, comments_count: m.comments_count ?? 0, permalink: m.permalink })) });
    } catch (e) { return fail(e); }
  });

  // --- 19–22: COMPUTED INTELLIGENCE ENGINES ---

  server.tool("ig_full_audit_bundle", "One-shot executive audit (50-subrequest safe): profile + last N posts (default 12, max 15) with insights + Format Comparison + Top 5 vs Bottom 5 posts.", { ig_account_id: z.string().optional(), posts_to_analyze: z.number().int().min(5).max(15).optional() }, READ_ONLY, async ({ ig_account_id, posts_to_analyze }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const [profile, mediaList] = await Promise.all([
        client.request(acct.igAccountId, { fields: "id,username,name,biography,website,followers_count,follows_count,media_count" }, { accessToken: acct.pageAccessToken }),
        client.paginate<MediaItem>(`${acct.igAccountId}/media`, { fields: "id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count" }, posts_to_analyze || 12, acct.pageAccessToken),
      ]);
      const enriched = await Promise.all(
        mediaList.map(async (m) => {
          const { metrics } = await client.getMediaInsightsSafe(m.id, m.media_type, m.media_product_type, acct.pageAccessToken);
          return {
            id: m.id,
            format: m.media_product_type === "REELS" ? "REEL" : m.media_type,
            timestamp: m.timestamp,
            hook_line: extractHookLine(m.caption),
            hashtag_count: extractHashtags(m.caption).length,
            permalink: m.permalink,
            views: metrics.views || 0,
            reach: metrics.reach || 0,
            likes: metrics.likes ?? m.like_count ?? 0,
            comments: metrics.comments ?? m.comments_count ?? 0,
            saved: metrics.saved || 0,
            shares: metrics.shares || 0,
            avg_watch_time_ms: metrics.ig_reels_avg_watch_time || null,
            ...computeRates(metrics, m),
          };
        })
      );
      const byFormat: Record<string, typeof enriched> = {};
      for (const p of enriched) (byFormat[p.format] ||= []).push(p);
      const format_comparison = Object.entries(byFormat).map(([format, list]) => {
        const avg = (fn: (x: (typeof enriched)[number]) => number) => Number((list.reduce((s, x) => s + fn(x), 0) / list.length).toFixed(2));
        return { format, count: list.length, avg_views: avg((x) => x.views), avg_reach: avg((x) => x.reach), avg_saves: avg((x) => x.saved), avg_shares: avg((x) => x.shares), avg_engagement_rate_pct: avg((x) => x.engagement_rate_by_reach_pct) };
      });
      const byReach = [...enriched].sort((a, b) => b.reach - a.reach);
      const bySaves = [...enriched].sort((a, b) => b.saved - a.saved);
      return ok({ profile, posts_analyzed: enriched.length, format_comparison, top_5_by_reach: byReach.slice(0, 5), top_5_by_saves: bySaves.slice(0, 5), bottom_5_by_reach: byReach.slice(-5).reverse(), all_posts: enriched });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_compare_formats", "Compare Reels vs Carousels vs Single Images across your recent posts (default 12, max 15).", { ig_account_id: z.string().optional(), posts_limit: z.number().int().min(5).max(15).optional() }, READ_ONLY, async ({ ig_account_id, posts_limit }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const list = await client.paginate<MediaItem>(`${acct.igAccountId}/media`, { fields: "id,media_type,media_product_type,like_count,comments_count" }, posts_limit || 12, acct.pageAccessToken);
      const buckets: Record<string, { count: number; views: number; reach: number; saved: number; shares: number; likes: number; comments: number }> = {};
      for (const m of list) {
        const fmt = m.media_product_type === "REELS" ? "REEL" : m.media_type;
        const { metrics } = await client.getMediaInsightsSafe(m.id, m.media_type, m.media_product_type, acct.pageAccessToken);
        const b = (buckets[fmt] ||= { count: 0, views: 0, reach: 0, saved: 0, shares: 0, likes: 0, comments: 0 });
        b.count++; b.views += metrics.views || 0; b.reach += metrics.reach || 0; b.saved += metrics.saved || 0; b.shares += metrics.shares || 0; b.likes += metrics.likes ?? m.like_count ?? 0; b.comments += metrics.comments ?? m.comments_count ?? 0;
      }
      return ok({ account: `@${acct.username}`, sampled_posts: list.length, format_breakdown: Object.entries(buckets).map(([format, b]) => ({ format, posts_count: b.count, avg_views: Math.round(b.views / b.count), avg_reach: Math.round(b.reach / b.count), avg_saves: Number((b.saved / b.count).toFixed(1)), avg_shares: Number((b.shares / b.count).toFixed(1)) })) });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_analyze_hooks_and_captions", "Pair first-line hooks, caption length, CTA presence & hashtag count with real views/reach/saves/shares (default 12, max 15).", { ig_account_id: z.string().optional(), posts_limit: z.number().int().min(5).max(15).optional() }, READ_ONLY, async ({ ig_account_id, posts_limit }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const list = await client.paginate<MediaItem>(`${acct.igAccountId}/media`, { fields: "id,caption,media_type,media_product_type,timestamp,permalink,like_count,comments_count" }, posts_limit || 12, acct.pageAccessToken);
      const rows = await Promise.all(list.map(async (m) => {
        const { metrics } = await client.getMediaInsightsSafe(m.id, m.media_type, m.media_product_type, acct.pageAccessToken);
        const c = m.caption || "";
        return { id: m.id, format: m.media_product_type === "REELS" ? "REEL" : m.media_type, hook_line: extractHookLine(c), caption_chars: c.length, hashtag_count: extractHashtags(c).length, has_question: /\?/.test(c), has_cta: /\b(dm|comment|save|share|link in bio|follow|click|whatsapp|call)\b/i.test(c), views: metrics.views || 0, reach: metrics.reach || 0, saved: metrics.saved || 0, shares: metrics.shares || 0, ...computeRates(metrics, m), permalink: m.permalink };
      }));
      return ok({ account: `@${acct.username}`, analyzed_posts: rows.length, hooks_data: rows });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_find_unanswered_comments", "Scan recent posts and return all audience comments your account hasn't replied to yet.", { ig_account_id: z.string().optional(), posts_to_scan: z.number().int().min(1).max(15).optional() }, READ_ONLY, async ({ ig_account_id, posts_to_scan }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const me = acct.username.toLowerCase();
      const posts = await client.paginate<MediaItem>(`${acct.igAccountId}/media`, { fields: "id,caption,timestamp,permalink,comments_count" }, posts_to_scan || 10, acct.pageAccessToken);
      const unanswered = [];
      for (const p of posts) {
        if (!p.comments_count) continue;
        const comments = await client.paginate<{ id: string; text: string; username?: string; timestamp: string; replies?: { data?: Array<{ username?: string }> } }>(`${p.id}/comments`, { fields: "id,text,username,timestamp,replies{username}" }, 50, acct.pageAccessToken);
        for (const c of comments) {
          if (c.username?.toLowerCase() === me) continue;
          if (!(c.replies?.data || []).some((r) => r.username?.toLowerCase() === me)) {
            unanswered.push({ comment_id: c.id, commenter: c.username, text: c.text, timestamp: c.timestamp, post_id: p.id, post_hook: extractHookLine(p.caption), post_permalink: p.permalink });
          }
        }
      }
      return ok({ account: `@${acct.username}`, posts_scanned: posts.length, unanswered_count: unanswered.length, unanswered_comments: unanswered });
    } catch (e) { return fail(e); }
  });

  // --- 23–24: FREE D1 INFINITE HISTORICAL MEMORY ENGINE ---

  server.tool("ig_snapshot_now", "Save a live snapshot of account followers + active 24h Stories into free Cloudflare D1 so expired Stories and >90-day growth are permanently preserved.", { ig_account_id: z.string().optional() }, READ_ONLY, async ({ ig_account_id }) => {
    try {
      if (!env.HISTORY_DB) {
        return ok({ status: "d1_not_configured", message: "Bind a free Cloudflare D1 database as HISTORY_DB in wrangler.json to enable infinite historical archiving." });
      }
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      const snap = await captureAccountSnapshot(env.HISTORY_DB, acct, client);
      return ok({ status: "saved", account: `@${acct.username}`, ...snap });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_get_historical_trends", "Query permanent D1 historical snapshots (follower growth beyond 90 days + archived expired Stories).", { ig_account_id: z.string().optional(), days: z.number().int().min(7).max(730).optional() }, READ_ONLY, async ({ ig_account_id, days }) => {
    try {
      if (!env.HISTORY_DB) {
        return ok({ status: "d1_not_configured", message: "Bind a free Cloudflare D1 database as HISTORY_DB in wrangler.json to enable infinite historical queries." });
      }
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      await ensureD1Schema(env.HISTORY_DB);
      const limit = days || 90;
      const [snaps, stories] = await Promise.all([
        env.HISTORY_DB.prepare(`SELECT * FROM account_snapshots WHERE ig_account_id = ? ORDER BY snapshot_date DESC LIMIT ?`).bind(acct.igAccountId, limit).all(),
        env.HISTORY_DB.prepare(`SELECT * FROM story_archive WHERE ig_account_id = ? ORDER BY posted_at DESC LIMIT 50`).bind(acct.igAccountId).all(),
      ]);
      return ok({ account: `@${acct.username}`, daily_snapshots: snaps.results, archived_stories: stories.results });
    } catch (e) { return fail(e); }
  });

  // --- 25–26: META MARKETING API v27.0 (PAID ADS + ORGANIC UNIFIED) ---

  server.tool("meta_list_ad_accounts", "List Meta Ad Accounts accessible to the logged-in user (requires ads_read permission).", {}, READ_ONLY, async () => {
    try {
      getClient();
      return ok({ ad_accounts: props!.adAccounts || [] });
    } catch (e) { return fail(e); }
  });

  server.tool(
    "meta_get_ad_insights",
    "Read Paid Meta Ads performance (spend, impressions, reach, clicks, CTR, CPC, leads/actions, CPL, ROAS) alongside organic Instagram data.",
    {
      ad_account_id: z.string().optional().describe("Ad Account ID (e.g., act_123456). Defaults to first linked Ad Account."),
      date_preset: z.enum(["today", "yesterday", "last_7d", "last_14d", "last_30d", "this_month", "last_month"]).optional(),
      level: z.enum(["account", "campaign", "adset", "ad"]).optional(),
    },
    READ_ONLY,
    async ({ ad_account_id, date_preset, level }) => {
      try {
        const client = getClient();
        const target = ad_account_id || props!.adAccounts?.[0]?.adAccountId;
        if (!target) throw new Error("No Meta Ad Account found on your Facebook login.");
        const acctId = target.startsWith("act_") ? target : `act_${target}`;
        const res = await client.request(
          `${acctId}/insights`,
          {
            level: level || "campaign",
            date_preset: date_preset || "last_30d",
            fields: "campaign_name,adset_name,ad_name,spend,impressions,reach,clicks,ctr,cpc,cpm,actions,cost_per_action_type,purchase_roas",
            limit: 50,
          }
        );
        return ok({ ad_account_id: acctId, date_preset: date_preset || "last_30d", level: level || "campaign", insights: res });
      } catch (e) { return fail(e); }
    }
  );

  // --- 27–30: GUARDED PUBLISH & ACTION TOOLS ---

  server.tool(
    "ig_publish_media",
    "Publish an Image or Reel to Instagram (supports 2026 is_ai_generated label + checks config_issue warnings). Always confirm caption & media URL with the user first.",
    {
      media_type: z.enum(["IMAGE", "REELS"]),
      media_url: z.string().url().describe("Publicly accessible HTTPS URL of the JPEG image or MP4 video."),
      caption: z.string().max(2200).optional(),
      share_to_feed: z.boolean().optional().describe("For REELS: also show on main profile grid (default: true)."),
      is_ai_generated: z.boolean().optional().describe("Mark content with Meta's AI-generated disclosure label."),
      ig_account_id: z.string().optional(),
    },
    GUARDED_WRITE,
    async ({ media_type, media_url, caption, share_to_feed, is_ai_generated, ig_account_id }) => {
      try {
        const client = getClient();
        const acct = client.resolveAccount(ig_account_id);
        const containerParams: Record<string, string | boolean | undefined> = {
          caption,
          is_ai_generated: is_ai_generated ? true : undefined,
        };
        if (media_type === "REELS") {
          containerParams.media_type = "REELS";
          containerParams.video_url = media_url;
          containerParams.share_to_feed = share_to_feed ?? true;
        } else {
          containerParams.image_url = media_url;
        }

        const container = await client.request<{ id: string }>(`${acct.igAccountId}/media`, containerParams, {
          method: "POST",
          accessToken: acct.pageAccessToken,
        });
        const published = await client.request<{ id: string; config_issue?: unknown }>(
          `${acct.igAccountId}/media_publish`,
          { creation_id: container.id },
          { method: "POST", accessToken: acct.pageAccessToken }
        );
        return ok({ status: "published", account: `@${acct.username}`, media_id: published.id, config_issue: published.config_issue ?? null });
      } catch (e) { return fail(e); }
    }
  );

  server.tool("ig_reply_to_comment", "Post a public reply to an Instagram comment ID (confirm text with user first).", { comment_id: z.string(), message: z.string().min(1).max(2200), ig_account_id: z.string().optional() }, GUARDED_WRITE, async ({ comment_id, message, ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      return ok({ status: "replied", response: await client.request(`${comment_id}/replies`, { message }, { method: "POST", accessToken: acct.pageAccessToken }) });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_moderate_comment", "Hide or unhide a spam/abusive comment on your Instagram post (confirm first).", { comment_id: z.string(), hide: z.boolean(), ig_account_id: z.string().optional() }, GUARDED_WRITE, async ({ comment_id, hide, ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      return ok({ status: hide ? "hidden" : "unhidden", response: await client.request(comment_id, { hide }, { method: "POST", accessToken: acct.pageAccessToken }) });
    } catch (e) { return fail(e); }
  });

  server.tool("ig_send_dm_reply", "Send a text reply in an active 24h Instagram DM thread (confirm first).", { recipient_igsid: z.string(), message_text: z.string().min(1).max(1000), ig_account_id: z.string().optional() }, GUARDED_WRITE, async ({ recipient_igsid, message_text, ig_account_id }) => {
    try {
      const client = getClient();
      const acct = client.resolveAccount(ig_account_id);
      return ok({ status: "sent", response: await client.request(`${acct.pageId}/messages`, {}, { method: "POST", accessToken: acct.pageAccessToken, body: { recipient: { id: recipient_igsid }, message: { text: message_text } } }) });
    } catch (e) { return fail(e); }
  });

  // --- 31–39: ULTRAMCP V3.0 AUTOMATION, SALES BOT, REEL WATCH & LISTEN, SAFE AD CONTROLS ---
  registerV3Tools(
    server,
    env,
    () => {
      const c = getClient();
      return {
        resolveAccount: (id) => c.resolveAccount(id),
        request: (path, params, options) => c.request(path, params, options),
        getTokenExpiresAt: () => props?.tokenExpiresAt || 0,
        getDefaultAdAccountId: () => props?.adAccounts?.[0]?.adAccountId,
      };
    },
    ok,
    fail
  );

  // --- 5 PRE-BUILT TEAM PROMPTS ---

  server.prompt("office_morning_brief", "Daily morning command center across all connected office Instagram accounts.", {}, () => ({
    messages: [{ role: "user", content: { type: "text", text: "Call ig_portfolio_morning_brief and summarize all connected accounts in a crisp team dashboard: followers, latest post performance, top performer, and any account that needs attention today." } }],
  }));

  server.prompt("full_account_xray", "Complete 360-degree Instagram audit + 7-day growth plan.", { ig_account_id: z.string().optional() }, ({ ig_account_id }) => ({
    messages: [{ role: "user", content: { type: "text", text: `Run a 360-degree Instagram X-Ray${ig_account_id ? ` for ${ig_account_id}` : ""}. Call ig_full_audit_bundle, ig_get_account_insights, ig_get_follower_vs_nonfollower_split, and ig_get_audience_demographics. Deliver: (1) Health scorecard, (2) Follower vs Non-Follower reach diagnosis, (3) Winning formats & hooks, (4) Best posting times, and (5) Concrete 7-day action plan.` } }],
  }));

  server.prompt("organic_vs_paid_audit", "Compare organic Instagram performance against Paid Meta Ads to find best Reels to boost.", {}, () => ({
    messages: [{ role: "user", content: { type: "text", text: "Call ig_full_audit_bundle and meta_get_ad_insights (last_30d). Identify our top 3 organic Reels by save/share rate that should be turned into Paid Ads, and flag any underperforming active ad campaigns." } }],
  }));

  server.prompt("competitor_gap_analysis", "Benchmark against competitors and spot untapped content gaps.", { competitors: z.string() }, ({ competitors }) => ({
    messages: [{ role: "user", content: { type: "text", text: `Call ig_competitor_benchmark and ig_competitor_lookup for: ${competitors}. Compare engagement rates, hooks, and formats, and list 5 content gaps we can immediately capture.` } }],
  }));

  server.prompt("lead_and_comment_triage", "Find hot leads & unanswered questions across comments and DMs.", {}, () => ({
    messages: [{ role: "user", content: { type: "text", text: "Call ig_find_unanswered_comments and ig_list_dm_conversations. Group into Hot Leads, Buyer Questions, and General Engagement, and draft warm replies for my approval without sending anything yet." } }],
  }));

  return server;
}

// ============================================================================
// 6. CLOUDFLARE WORKER ENTRYPOINT (NEO ISOLATED + META WEBHOOK + OAUTH 2.1 + CRON)
// ============================================================================

const oauthProvider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: {
    async fetch(request: Request, env: Env, ctx: ExecutionContext & { props?: UserAuthProps }): Promise<Response> {
      const server = createInstagramMcpServer(env, ctx.props);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    },
  },
  defaultHandler: MetaOAuthHandler,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;

    // 1) Completely isolated READ-ONLY NEO Island routes (zero access to @sarthakrealtor tools or OAuth)
    if (pathname === "/neo-mcp" || pathname.startsWith("/neo/")) {
      return handleNeoRequest(request, env);
    }

    // 2) UltraMCP V3.0 Meta Webhook (Post-Aware Comment Auto-DM + 24/7 DM Sales Bot)
    if (pathname === "/webhook/meta") {
      return handleMetaWebhook(request, env, ctx);
    }

    // 3) Existing OAuth 2.1 + /mcp (39 tools)
    return oauthProvider.fetch(request, env, ctx);
  },

  // Free Cloudflare Cron Trigger (nightly at 11:55 PM IST): D1 snapshots + 10-day token expiry alert
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    if (!env.HISTORY_DB) return;
    await ensureD1Schema(env.HISTORY_DB);
    const rows = await env.HISTORY_DB.prepare(`SELECT ig_account_id, username, page_access_token FROM cron_accounts LIMIT 10`).all<{
      ig_account_id: string;
      username: string;
      page_access_token: string;
    }>();

    for (const row of rows.results || []) {
      const acct: LinkedInstagramAccount = {
        igAccountId: row.ig_account_id,
        username: row.username,
        pageId: "",
        pageName: "",
        pageAccessToken: row.page_access_token,
      };
      const fakeProps: UserAuthProps = {
        metaUserId: "cron",
        metaUserName: "cron",
        userAccessToken: row.page_access_token,
        tokenExpiresAt: Date.now() + 86_400_000,
        accounts: [acct],
        adAccounts: [],
        defaultIgAccountId: acct.igAccountId,
      };
      const client = new MetaGraphClient(fakeProps, env.META_GRAPH_VERSION);
      try {
        await captureAccountSnapshot(env.HISTORY_DB, acct, client);
      } catch {
        // Skip expired tokens cleanly without crashing other accounts
      }
    }

    try {
      await checkTokenExpiryAlerts(env);
    } catch {
      // Non-fatal
    }
  },
};
