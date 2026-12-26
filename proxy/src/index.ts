/**
 * Signing proxy for aScrobble's shared Last.fm API key.
 *
 * Keeps LASTFM_SHARED_SECRET off users' machines and Workers while allowing
 * non-Pro Last.fm users to authorize and scrobble using the app's existing
 * API key (only free write/auth methods are exposed: auth.getSession and
 * track.scrobble).
 *
 * Routes:
 *   GET  /health        -> { ok: true, api_key } (public key only)
 *   POST /auth/session  -> { token } -> { session_key, username }
 *   POST /scrobble      -> { session_key, plays } -> { accepted, ignored, errors, acceptedIndexes, failedIndexes }
 */
import { md5 } from "../../worker/src/md5";

const LASTFM_API_URL = "https://ws.audioscrobbler.com/2.0/";
const MAX_BATCH_SIZE = 50;
const MAX_STRING_LEN = 512;
const MAX_TOKEN_LEN = 256;

export interface ProxyEnv {
  LASTFM_API_KEY: string;
  LASTFM_SHARED_SECRET: string;
}

interface WirePlay {
  artist: string;
  track: string;
  album?: string;
  timestamp: number;
  duration_ms?: number;
}

function signParams(params: Record<string, string>, sharedSecret: string): string {
  const sigString =
    Object.keys(params)
      .filter((k) => k !== "format" && k !== "callback")
      .sort()
      .map((k) => `${k}${params[k]}`)
      .join("") + sharedSecret;
  return md5(sigString);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function isNonEmptyString(value: unknown, maxLen = MAX_STRING_LEN): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLen;
}

function validatePlay(raw: unknown): WirePlay | null {
  if (!raw || typeof raw !== "object") return null;
  const play = raw as Record<string, unknown>;
  if (!isNonEmptyString(play.artist) || !isNonEmptyString(play.track)) return null;
  if (typeof play.timestamp !== "number" || !Number.isSafeInteger(play.timestamp) || play.timestamp <= 0) {
    return null;
  }
  const album =
    typeof play.album === "string" && play.album.length <= MAX_STRING_LEN ? play.album : undefined;
  const duration_ms =
    typeof play.duration_ms === "number" && Number.isFinite(play.duration_ms) && play.duration_ms > 0
      ? Math.floor(play.duration_ms)
      : undefined;
  return { artist: play.artist, track: play.track, album, timestamp: play.timestamp, duration_ms };
}

async function handleAuthSession(request: Request, env: ProxyEnv): Promise<Response> {
  let body: { token?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }
  if (!isNonEmptyString(body.token, MAX_TOKEN_LEN)) {
    return json({ error: "invalid_token" }, 400);
  }

  const params: Record<string, string> = {
    method: "auth.getSession",
    api_key: env.LASTFM_API_KEY,
    token: body.token.trim(),
  };
  params.api_sig = signParams(params, env.LASTFM_SHARED_SECRET);
  params.format = "json";

  const url = new URL(LASTFM_API_URL);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }

  let resp: Response;
  try {
    resp = await fetch(url.toString(), { method: "GET" });
  } catch {
    return json({ error: "lastfm_unreachable" }, 502);
  }

  let parsed: any;
  try {
    parsed = await resp.json();
  } catch {
    return json({ error: "lastfm_invalid_response" }, 502);
  }

  if (!resp.ok || !parsed?.session?.key || !parsed?.session?.name) {
    const code = typeof parsed?.error === "number" ? parsed.error : undefined;
    const message = typeof parsed?.message === "string" ? parsed.message : "Last.fm authorization failed";
    return json({ error: "lastfm_auth_failed", code, message }, resp.ok ? 401 : resp.status);
  }

  return json({
    session_key: String(parsed.session.key),
    username: String(parsed.session.name),
  });
}

async function handleScrobble(request: Request, env: ProxyEnv): Promise<Response> {
  let body: { session_key?: unknown; plays?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  if (!isNonEmptyString(body.session_key, MAX_TOKEN_LEN)) {
    return json({ error: "invalid_session_key" }, 400);
  }
  if (!Array.isArray(body.plays) || body.plays.length === 0 || body.plays.length > MAX_BATCH_SIZE) {
    return json({ error: `plays must be a non-empty array of at most ${MAX_BATCH_SIZE} items` }, 400);
  }

  const plays: WirePlay[] = [];
  for (const item of body.plays) {
    const valid = validatePlay(item);
    if (!valid) {
      return json({ error: "invalid_play_payload" }, 400);
    }
    plays.push(valid);
  }

  const params: Record<string, string> = {
    method: "track.scrobble",
    api_key: env.LASTFM_API_KEY,
    sk: body.session_key.trim(),
  };

  plays.forEach((play, i) => {
    params[`artist[${i}]`] = play.artist;
    params[`track[${i}]`] = play.track;
    params[`timestamp[${i}]`] = String(play.timestamp);
    if (play.album) params[`album[${i}]`] = play.album;
    if (play.duration_ms) params[`duration[${i}]`] = String(Math.floor(play.duration_ms / 1000));
  });

  params.api_sig = signParams(params, env.LASTFM_SHARED_SECRET);
  params.format = "json";

  let resp: Response;
  try {
    resp = await fetch(LASTFM_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
  } catch {
    return json({ error: "lastfm_unreachable" }, 502);
  }

  if (!resp.ok) {
    return json({ error: "lastfm_http_error", status: resp.status }, resp.status >= 500 ? 502 : resp.status);
  }

  let parsed: any;
  try {
    parsed = await resp.json();
  } catch {
    return json({ error: "lastfm_invalid_response" }, 502);
  }

  const attr = parsed?.scrobbles?.["@attr"];
  const accepted = Number(attr?.accepted);
  const ignored = Number(attr?.ignored);
  if (
    !Number.isInteger(accepted) ||
    !Number.isInteger(ignored) ||
    accepted < 0 ||
    ignored < 0 ||
    accepted + ignored !== plays.length
  ) {
    const code = typeof parsed?.error === "number" ? parsed.error : undefined;
    const message = typeof parsed?.message === "string" ? parsed.message : "Unexpected Last.fm scrobble receipt";
    return json({ error: "lastfm_unexpected_receipt", code, message }, 502);
  }

  const entries = parsed.scrobbles.scrobble;
  const scrobbles = Array.isArray(entries) ? entries : entries ? [entries] : [];
  let acceptedIndexes: number[] = [];
  if (ignored === 0) {
    acceptedIndexes = plays.map((_, i) => i);
  } else if (scrobbles.length === plays.length) {
    const confirmed = plays
      .map((_, i) => i)
      .filter((i) => String(scrobbles[i]?.ignoredMessage?.code) === "0");
    if (confirmed.length === accepted) acceptedIndexes = confirmed;
  }

  return json({
    accepted,
    ignored,
    errors: 0,
    acceptedIndexes,
    failedIndexes: [],
  });
}

export default {
  async fetch(request: Request, env: ProxyEnv): Promise<Response> {
    if (!env.LASTFM_API_KEY || !env.LASTFM_SHARED_SECRET) {
      return json({ error: "proxy_not_configured" }, 500);
    }

    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, api_key: env.LASTFM_API_KEY });
    }
    if (request.method === "POST" && url.pathname === "/auth/session") {
      return handleAuthSession(request, env);
    }
    if (request.method === "POST" && url.pathname === "/scrobble") {
      return handleScrobble(request, env);
    }
    return json({ error: "not_found" }, 404);
  },
};
