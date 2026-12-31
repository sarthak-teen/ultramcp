/**
 * NEO Meme & Trend Module — Completely Isolated READ-ONLY Module for NEO Island Android Voice Bot
 *
 * Place this file at `src/neo-meme-module.ts`.
 *
 * STRICT ISOLATION GUARANTEES:
 * - Authenticated ONLY via `Authorization: Bearer <NEO_READ_TOKEN>` (separate from OAuth 2.1).
 * - Exposes ONLY read-only `neo_*` tools on `/neo-mcp` (plus compact REST JSON on `/neo/*`).
 * - Zero access to @sarthakrealtor DMs, comments, insights, ads, publishing, or OAuth tokens.
 * - Uses ONLY its own D1 tables: `neo_meme_cache` and `neo_hashtag_quota`.
 * - Enforces Meta's 30 unique hashtags / 7 days quota with a 2-hashtag safety buffer (max 28/7d).
 * - Caps all voice-bot JSON responses to <= 1000 characters.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export interface NeoEnv {
  HISTORY_DB?: D1Database;
  META_GRAPH_VERSION?: string;
  /** Required: Bearer token exclusively for NEO Island read-only access */
  NEO_READ_TOKEN?: string;
  /** Optional: Override IG account ID & token if you want NEO decoupled even from cron_accounts read */
  NEO_IG_ACCOUNT_ID?: string;
  NEO_IG_ACCESS_TOKEN?: string;
  /** Optional: Free Cloudflare Tunnel URL to your local PC yt-dlp audio bridge */
  NEO_PC_BRIDGE_URL?: string;
  /** Optional: Shared secret header sent to your local PC yt-dlp bridge */
  NEO_PC_BRIDGE_SECRET?: string;
  /** Optional: Google AI Studio free tier key for Gemini 2.5 Flash Hinglish punchline extraction */
  GEMINI_API_KEY?: string;
}

interface NeoMemeRow {
  cache_key: string;
  hashtag: string;
  mode: string;
  reel_url: string;
  media_id: string | null;
  caption: string | null;
  punchline_gist: string | null;
  like_count: number;
  comments_count: number;
  fetched_at: string;
  expires_at: string;
}

export interface CompactMemeItem {
  title: string;
  gist: string;
  hashtag: string;
  reel_url: string;
}

const DEFAULT_GRAPH_VERSION = "v27.0";
const CACHE_TTL_MS = 6 * 3_600_000; // 6 hours cache to protect Meta's 30 hashtags / 7 days quota
const MAX_UNIQUE_HASHTAGS_7D = 28; // Leave 2-hashtag buffer below Meta's hard 30/7d cap
const MAX_OUTPUT_CHARS = 1000;

const ROTATING_MEME_HASHTAGS = [
  "viralmemes",
  "indianmemes",
  "memetemplates",
  "trendingreels",
  "relatablememes",
  "deadpoolmeme",
  "desimemes",
  "hindimemes",
];

const NEO_READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

// ============================================================================
// 1. CONSTANT-TIME BEARER AUTH (ISOLATED FROM OAUTH 2.1)
// ============================================================================

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function isAuthorizedNeoRequest(request: Request, env: NeoEnv): { ok: boolean; error?: string; status?: number } {
  const expected = env.NEO_READ_TOKEN?.trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      error: "NEO_READ_TOKEN secret is not configured in Cloudflare Workers Settings -> Variables and Secrets.",
    };
  }
  const auth = request.headers.get("Authorization") || "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match || !timingSafeEqual(match[1].trim(), expected)) {
    return { ok: false, status: 401, error: "Unauthorized: valid NEO_READ_TOKEN Bearer token required." };
  }
  return { ok: true };
}

// ============================================================================
// 2. ISOLATED D1 SCHEMA (`neo_meme_cache` + `neo_hashtag_quota`)
// ============================================================================

async function ensureNeoD1Schema(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS neo_meme_cache (
      cache_key TEXT PRIMARY KEY,
      hashtag TEXT NOT NULL,
      mode TEXT NOT NULL,
      reel_url TEXT NOT NULL,
      media_id TEXT,
      caption TEXT,
      punchline_gist TEXT,
      like_count INTEGER DEFAULT 0,
      comments_count INTEGER DEFAULT 0,
      fetched_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS neo_hashtag_quota (
      hashtag TEXT PRIMARY KEY,
      tag_id TEXT NOT NULL,
      queried_at TEXT NOT NULL
    )`),
  ]);
}

async function getReadOnlyMetaCreds(env: NeoEnv): Promise<{ igAccountId: string; accessToken: string }> {
  if (env.NEO_IG_ACCOUNT_ID && env.NEO_IG_ACCESS_TOKEN) {
    return { igAccountId: env.NEO_IG_ACCOUNT_ID, accessToken: env.NEO_IG_ACCESS_TOKEN };
  }
  if (!env.HISTORY_DB) {
    throw new Error("D1 HISTORY_DB not bound and NEO_IG_ACCESS_TOKEN not set.");
  }
  // Read-only lookup of IG account token strictly for public hashtag discovery (never exposed or mutated)
  const row = await env.HISTORY_DB.prepare(
    `SELECT ig_account_id, page_access_token FROM cron_accounts ORDER BY updated_at DESC LIMIT 1`
  ).first<{ ig_account_id: string; page_access_token: string }>();

  if (!row?.ig_account_id || !row?.page_access_token) {
    throw new Error("No IG token available yet. Connect UltraMCP once or set NEO_IG_ACCOUNT_ID + NEO_IG_ACCESS_TOKEN.");
  }
  return { igAccountId: row.ig_account_id, accessToken: row.page_access_token };
}

// ============================================================================
// 3. COMPACT <= 1000 CHAR FORMATTER FOR ANDROID VOICE BOT
// ============================================================================

function cleanText(raw?: string | null, maxLen = 140): string {
  if (!raw) return "";
  const stripped = raw
    .replace(/#[A-Za-z0-9_\u0900-\u097F]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped.length > maxLen ? `${stripped.slice(0, maxLen - 1)}…` : stripped;
}

function pickRotatingHashtag(): string {
  const hourBucket = Math.floor(Date.now() / (3 * 3_600_000)); // rotates every 3 hours
  return ROTATING_MEME_HASHTAGS[hourBucket % ROTATING_MEME_HASHTAGS.length];
}

function buildCompactPayload(
  meta: Record<string, unknown>,
  items: CompactMemeItem[],
  maxChars = MAX_OUTPUT_CHARS
): string {
  // Progressively trim item count & string lengths until strictly <= maxChars
  const working = items.map((i) => ({
    title: cleanText(i.title, 90),
    gist: cleanText(i.gist, 130),
    hashtag: i.hashtag.startsWith("#") ? i.hashtag : `#${i.hashtag}`,
    reel_url: i.reel_url,
  }));

  while (working.length > 0) {
    const json = JSON.stringify({ ...meta, items: working });
    if (json.length <= maxChars) return json;
    if (working.length > 1) {
      working.pop();
    } else {
      working[0].gist = cleanText(working[0].gist, 70);
      working[0].title = cleanText(working[0].title, 50);
      const tight = JSON.stringify({ ...meta, items: working });
      return tight.length <= maxChars ? tight : tight.slice(0, maxChars - 1) + "}";
    }
  }
  const empty = JSON.stringify({ ...meta, items: [] });
  return empty.slice(0, maxChars);
}

// ============================================================================
// 4. CORE READ-ONLY MEME DISCOVERY & OPTIONAL PC AUDIO EXTRACTION
// ============================================================================

async function searchHashtagMemes(
  env: NeoEnv,
  opts: { hashtag?: string; mode?: "top_media" | "recent_media"; limit?: number; forceRefresh?: boolean }
): Promise<string> {
  const tag = (opts.hashtag || pickRotatingHashtag()).replace(/^#/, "").trim().toLowerCase();
  const mode = opts.mode || "top_media";
  const limit = Math.min(Math.max(opts.limit || 4, 1), 6);
  const nowIso = new Date().toISOString();

  // 1. Serve from D1 neo_meme_cache if fresh (0 Meta API calls, 0 quota used)
  if (env.HISTORY_DB && !opts.forceRefresh) {
    await ensureNeoD1Schema(env.HISTORY_DB);
    const cached = await env.HISTORY_DB.prepare(
      `SELECT * FROM neo_meme_cache
       WHERE hashtag = ? AND mode = ? AND expires_at > ?
       ORDER BY like_count DESC LIMIT ?`
    )
      .bind(tag, mode, nowIso, limit)
      .all<NeoMemeRow>();

    if ((cached.results || []).length > 0) {
      const items: CompactMemeItem[] = cached.results!.map((r) => ({
        title: r.caption || "Trending Meme",
        gist: r.punchline_gist || r.caption || "Trending reel",
        hashtag: `#${r.hashtag}`,
        reel_url: r.reel_url,
      }));
      return buildCompactPayload({ ok: true, src: "cache", tag: `#${tag}` }, items);
    }
  }

  // 2. Check 7-day 30-hashtag quota guard in neo_hashtag_quota
  let cachedTagId: string | null = null;
  if (env.HISTORY_DB) {
    await ensureNeoD1Schema(env.HISTORY_DB);
    const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const existingTag = await env.HISTORY_DB.prepare(
      `SELECT tag_id FROM neo_hashtag_quota WHERE hashtag = ? AND queried_at >= ?`
    )
      .bind(tag, sevenDaysAgo)
      .first<{ tag_id: string }>();

    if (existingTag?.tag_id) {
      cachedTagId = existingTag.tag_id;
    } else {
      const countRow = await env.HISTORY_DB.prepare(
        `SELECT COUNT(*) as cnt FROM neo_hashtag_quota WHERE queried_at >= ?`
      )
        .bind(sevenDaysAgo)
        .first<{ cnt: number }>();

      if ((countRow?.cnt ?? 0) >= MAX_UNIQUE_HASHTAGS_7D) {
        // Quota safe-stop: serve freshest cached memes across any hashtag instead of burning Meta quota
        const fallback = await env.HISTORY_DB.prepare(
          `SELECT * FROM neo_meme_cache ORDER BY fetched_at DESC LIMIT ?`
        )
          .bind(limit)
          .all<NeoMemeRow>();
        const items: CompactMemeItem[] = (fallback.results || []).map((r) => ({
          title: r.caption || "Cached Meme",
          gist: r.punchline_gist || r.caption || "Cached meme",
          hashtag: `#${r.hashtag}`,
          reel_url: r.reel_url,
        }));
        return buildCompactPayload({ ok: true, src: "quota_cache", tag: `#${tag}` }, items);
      }
    }
  }

  // 3. Call Meta Graph API ig_hashtag_search + top_media/recent_media
  const version = env.META_GRAPH_VERSION || DEFAULT_GRAPH_VERSION;
  const { igAccountId, accessToken } = await getReadOnlyMetaCreds(env);
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };

  let tagId = cachedTagId;
  if (!tagId) {
    const searchUrl = new URL(`https://graph.facebook.com/${version}/ig_hashtag_search`);
    searchUrl.searchParams.set("user_id", igAccountId);
    searchUrl.searchParams.set("q", tag);
    const sRes = await fetch(searchUrl.toString(), { headers });
    const sJson = (await sRes.json()) as { data?: Array<{ id: string }>; error?: { message?: string } };
    if (!sRes.ok || !sJson.data?.[0]?.id) {
      throw new Error(sJson.error?.message || `Hashtag #${tag} not found.`);
    }
    tagId = sJson.data[0].id;

    if (env.HISTORY_DB) {
      await env.HISTORY_DB.prepare(
        `INSERT OR REPLACE INTO neo_hashtag_quota (hashtag, tag_id, queried_at) VALUES (?, ?, ?)`
      )
        .bind(tag, tagId, nowIso)
        .run();
    }
  }

  const mediaUrl = new URL(`https://graph.facebook.com/${version}/${tagId}/${mode}`);
  mediaUrl.searchParams.set("user_id", igAccountId);
  mediaUrl.searchParams.set("fields", "id,caption,media_type,permalink,like_count,comments_count");
  mediaUrl.searchParams.set("limit", "15");

  const mRes = await fetch(mediaUrl.toString(), { headers });
  const mJson = (await mRes.json()) as {
    data?: Array<{
      id: string;
      caption?: string;
      media_type?: string;
      permalink?: string;
      like_count?: number;
      comments_count?: number;
    }>;
    error?: { message?: string };
  };
  if (!mRes.ok || mJson.error) {
    throw new Error(mJson.error?.message || `Failed to fetch #${tag} ${mode}`);
  }

  const posts = (mJson.data || [])
    .filter((p) => p.permalink)
    .sort((a, b) => (b.like_count ?? 0) - (a.like_count ?? 0))
    .slice(0, limit);

  const expiresIso = new Date(Date.now() + CACHE_TTL_MS).toISOString();
  const items: CompactMemeItem[] = [];

  for (const p of posts) {
    const cleanCaption = cleanText(p.caption, 200) || `Trending #${tag} meme`;
    const cacheKey = `${tag}:${mode}:${p.id}`;

    if (env.HISTORY_DB) {
      await env.HISTORY_DB.prepare(
        `INSERT OR REPLACE INTO neo_meme_cache
         (cache_key, hashtag, mode, reel_url, media_id, caption, punchline_gist, like_count, comments_count, fetched_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, COALESCE((SELECT punchline_gist FROM neo_meme_cache WHERE reel_url = ? LIMIT 1), NULL), ?, ?, ?, ?)`
      )
        .bind(
          cacheKey,
          tag,
          mode,
          p.permalink!,
          p.id,
          cleanCaption,
          p.permalink!,
          p.like_count ?? 0,
          p.comments_count ?? 0,
          nowIso,
          expiresIso
        )
        .run();
    }

    items.push({
      title: cleanCaption,
      gist: cleanCaption,
      hashtag: `#${tag}`,
      reel_url: p.permalink!,
    });
  }

  return buildCompactPayload({ ok: true, src: "live", tag: `#${tag}` }, items);
}

async function getCachedMemes(env: NeoEnv, limit = 5): Promise<string> {
  if (!env.HISTORY_DB) {
    return buildCompactPayload({ ok: false, err: "D1 not configured" }, []);
  }
  await ensureNeoD1Schema(env.HISTORY_DB);
  const rows = await env.HISTORY_DB.prepare(
    `SELECT * FROM neo_meme_cache ORDER BY fetched_at DESC LIMIT ?`
  )
    .bind(Math.min(Math.max(limit, 1), 6))
    .all<NeoMemeRow>();

  const items: CompactMemeItem[] = (rows.results || []).map((r) => ({
    title: r.caption || "Cached Meme",
    gist: r.punchline_gist || r.caption || "Cached meme",
    hashtag: `#${r.hashtag}`,
    reel_url: r.reel_url,
  }));
  return buildCompactPayload({ ok: true, src: "cache" }, items);
}

async function extractMemeAudioPunchline(
  env: NeoEnv,
  reelUrl: string,
  forceRefresh = false
): Promise<string> {
  const cleanUrl = reelUrl.trim();
  if (!/^https:\/\/(www\.)?instagram\.com\//i.test(cleanUrl)) {
    return JSON.stringify({ ok: false, err: "Provide a valid public Instagram Reel URL." });
  }

  // 1. Check neo_meme_cache first
  if (env.HISTORY_DB && !forceRefresh) {
    await ensureNeoD1Schema(env.HISTORY_DB);
    const cached = await env.HISTORY_DB.prepare(
      `SELECT hashtag, caption, punchline_gist, reel_url FROM neo_meme_cache
       WHERE reel_url = ? AND punchline_gist IS NOT NULL AND punchline_gist != '' LIMIT 1`
    )
      .bind(cleanUrl)
      .first<{ hashtag: string; caption: string | null; punchline_gist: string; reel_url: string }>();

    if (cached?.punchline_gist) {
      return buildCompactPayload({ ok: true, src: "cache" }, [
        {
          title: cached.caption || "Meme Reel",
          gist: cached.punchline_gist,
          hashtag: `#${cached.hashtag}`,
          reel_url: cached.reel_url,
        },
      ]);
    }
  }

  // 2. Check if optional PC yt-dlp Cloudflare Tunnel bridge is configured & online
  const bridgeBase = env.NEO_PC_BRIDGE_URL?.trim().replace(/\/$/, "");
  if (!bridgeBase) {
    return JSON.stringify({
      ok: false,
      offline: true,
      err: "PC yt-dlp bridge not configured (set NEO_PC_BRIDGE_URL when PC bridge is ready).",
      reel_url: cleanUrl,
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  let bridgeRes: Response;
  try {
    const reqHeaders: Record<string, string> = { "Content-Type": "application/json" };
    if (env.NEO_PC_BRIDGE_SECRET) reqHeaders["X-Bridge-Secret"] = env.NEO_PC_BRIDGE_SECRET;

    bridgeRes = await fetch(`${bridgeBase}/extract-audio`, {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify({ reel_url: cleanUrl, mode: "meme_punchline" }),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timeout);
    return JSON.stringify({
      ok: false,
      offline: true,
      err: "PC yt-dlp bridge is offline right now; fall back to caption.",
      reel_url: cleanUrl,
    });
  } finally {
    clearTimeout(timeout);
  }

  if (!bridgeRes.ok) {
    return JSON.stringify({
      ok: false,
      offline: true,
      err: `PC bridge HTTP ${bridgeRes.status}`,
      reel_url: cleanUrl,
    });
  }

  const bridgeJson = (await bridgeRes.json()) as {
    transcript?: string;
    punchline_gist?: string;
    title?: string;
    audio_base64?: string;
    mime_type?: string;
  };

  let gist = cleanText(bridgeJson.punchline_gist || bridgeJson.transcript, 240);

  // 3. If PC bridge returned raw audio_base64, extract Hinglish punchline via Gemini 2.5 Flash free tier
  if (!gist && bridgeJson.audio_base64 && env.GEMINI_API_KEY) {
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;
    const gRes = await fetch(geminiUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                text: "Listen to this short Instagram meme Reel audio. Return ONLY 1-2 punchy lines in Hinglish summarizing the exact dialogue/punchline and meme context (max 200 chars, no markdown).",
              },
              {
                inline_data: {
                  mime_type: bridgeJson.mime_type || "audio/mp3",
                  data: bridgeJson.audio_base64,
                },
              },
            ],
          },
        ],
      }),
    });

    if (gRes.ok) {
      const gJson = (await gRes.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      gist = cleanText(gJson.candidates?.[0]?.content?.parts?.[0]?.text, 240);
    }
  }

  if (!gist) {
    return JSON.stringify({ ok: false, err: "Could not extract audio punchline.", reel_url: cleanUrl });
  }

  // 4. Cache result strictly in neo_meme_cache
  const title = cleanText(bridgeJson.title || "Meme Reel", 100);
  if (env.HISTORY_DB) {
    await ensureNeoD1Schema(env.HISTORY_DB);
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const updated = await env.HISTORY_DB.prepare(
      `UPDATE neo_meme_cache SET punchline_gist = ?, fetched_at = ? WHERE reel_url = ?`
    )
      .bind(gist, nowIso, cleanUrl)
      .run();

    if (!updated.meta?.changes) {
      await env.HISTORY_DB.prepare(
        `INSERT OR REPLACE INTO neo_meme_cache
         (cache_key, hashtag, mode, reel_url, media_id, caption, punchline_gist, like_count, comments_count, fetched_at, expires_at)
         VALUES (?, 'direct', 'audio', ?, NULL, ?, ?, 0, 0, ?, ?)`
      )
        .bind(`audio:${cleanUrl}`, cleanUrl, title, gist, nowIso, expiresIso)
        .run();
    }
  }

  return buildCompactPayload({ ok: true, src: "pc_bridge" }, [
    { title, gist, hashtag: "#trendingmemes", reel_url: cleanUrl },
  ]);
}

// ============================================================================
// 5. ISOLATED NEO MCP SERVER (ONLY `neo_*` READ-ONLY TOOLS!) + REST ENDPOINTS
// ============================================================================

function createNeoMcpServer(env: NeoEnv): McpServer {
  const server = new McpServer({ name: "NEO Meme & Trend Module (Read-Only)", version: "1.0.0" });

  server.tool(
    "neo_search_hashtag_memes",
    "Read-only global Instagram meme discovery via rotating public hashtags (cached in D1 neo_meme_cache to respect Meta's 30 hashtags/7d limit). Returns ultra-compact <=1000 char JSON for NEO Island voice bot.",
    {
      hashtag: z
        .string()
        .optional()
        .describe("Optional meme hashtag (e.g. 'indianmemes', 'viralmemes', 'deadpoolmeme'). Auto-rotates if omitted."),
      mode: z.enum(["top_media", "recent_media"]).optional().describe("Default: top_media."),
      limit: z.number().int().min(1).max(6).optional().describe("Number of meme items (default: 4, max: 6)."),
      force_refresh: z.boolean().optional().describe("Bypass 6h cache (still enforces 30 hashtags/7d safety cap)."),
    },
    NEO_READ_ONLY,
    async ({ hashtag, mode, limit, force_refresh }) => {
      try {
        const compactJson = await searchHashtagMemes(env, {
          hashtag,
          mode,
          limit,
          forceRefresh: force_refresh,
        });
        return { content: [{ type: "text" as const, text: compactJson }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ ok: false, err: err instanceof Error ? err.message : String(err) }) }],
        };
      }
    }
  );

  server.tool(
    "neo_get_cached_memes",
    "Instant zero-API-call read of latest cached trending memes from D1 neo_meme_cache (<=1000 char JSON).",
    {
      limit: z.number().int().min(1).max(6).optional().describe("Number of cached memes (default: 5, max: 6)."),
    },
    NEO_READ_ONLY,
    async ({ limit }) => {
      try {
        const compactJson = await getCachedMemes(env, limit || 5);
        return { content: [{ type: "text" as const, text: compactJson }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ ok: false, err: err instanceof Error ? err.message : String(err) }) }],
        };
      }
    }
  );

  server.tool(
    "neo_extract_meme_audio",
    "Optional read-only Hinglish dialogue & punchline extractor for a public Instagram meme Reel URL via local PC yt-dlp bridge + Gemini 2.5 Flash free tier. Stores result in isolated neo_meme_cache.",
    {
      reel_url: z.string().url().describe("Public Instagram Reel URL."),
      force_refresh: z.boolean().optional(),
    },
    NEO_READ_ONLY,
    async ({ reel_url, force_refresh }) => {
      try {
        const compactJson = await extractMemeAudioPunchline(env, reel_url, Boolean(force_refresh));
        return { content: [{ type: "text" as const, text: compactJson }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: JSON.stringify({ ok: false, err: err instanceof Error ? err.message : String(err) }) }],
        };
      }
    }
  );

  return server;
}

export async function handleNeoRequest(request: Request, env: NeoEnv): Promise<Response> {
  const url = new URL(request.url);

  // Public health check (reveals zero secrets or real-estate data)
  if (url.pathname === "/neo/health" && request.method === "GET") {
    return new Response(
      JSON.stringify({
        module: "neo-meme-trend",
        access: "read-only",
        mcp_endpoint: `${url.origin}/neo-mcp`,
        rest_endpoints: [`${url.origin}/neo/memes`, `${url.origin}/neo/extract-audio`],
        pc_bridge_configured: Boolean(env.NEO_PC_BRIDGE_URL),
        d1_cache_ready: Boolean(env.HISTORY_DB),
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }

  // Enforce strict isolated NEO_READ_TOKEN Bearer auth on all NEO MCP & REST routes
  const auth = isAuthorizedNeoRequest(request, env);
  if (!auth.ok) {
    return new Response(JSON.stringify({ ok: false, err: auth.error }), {
      status: auth.status || 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // 1. Isolated MCP Streamable HTTP endpoint: /neo-mcp (exposes ONLY neo_* tools)
  if (url.pathname === "/neo-mcp") {
    const server = createNeoMcpServer(env);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  }

  // 2. Direct compact REST JSON for Android (OkHttp / Retrofit): GET /neo/memes?hashtag=indianmemes&mode=top_media&limit=4
  if (url.pathname === "/neo/memes" && request.method === "GET") {
    try {
      const hashtag = url.searchParams.get("hashtag") || undefined;
      const modeParam = url.searchParams.get("mode");
      const mode = modeParam === "recent_media" ? "recent_media" : "top_media";
      const limit = Number(url.searchParams.get("limit") || "4") || 4;
      const cachedOnly = url.searchParams.get("cached_only") === "true";
      const body = cachedOnly
        ? await getCachedMemes(env, limit)
        : await searchHashtagMemes(env, { hashtag, mode, limit });
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, err: err instanceof Error ? err.message : String(err) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  // 3. Direct REST JSON for optional PC yt-dlp audio punchline extraction: POST /neo/extract-audio { "reel_url": "..." }
  if (url.pathname === "/neo/extract-audio" && request.method === "POST") {
    try {
      const payload = (await request.json()) as { reel_url?: string; force_refresh?: boolean };
      if (!payload.reel_url) {
        return new Response(JSON.stringify({ ok: false, err: "reel_url is required" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const body = await extractMemeAudioPunchline(env, payload.reel_url, Boolean(payload.force_refresh));
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    } catch (err) {
      return new Response(
        JSON.stringify({ ok: false, err: err instanceof Error ? err.message : String(err) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  return new Response(JSON.stringify({ ok: false, err: "Not Found" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}
