import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppleTrack, Env } from "../src/env";
import type { LedgerData } from "../src/ledger";
import { KV_KEY_APPLE_DEV_TOKEN, KV_KEY_APPLE_USER_TOKEN } from "../src/kv_keys";

function track(id: string): AppleTrack {
  return { id, name: id, artist: "Artist", album: "Album", duration_ms: 180_000 };
}

function appleList(tracks: AppleTrack[]): Response {
  return Response.json({
    data: tracks.map((song) => ({
      id: song.id,
      type: "songs",
      attributes: {
        name: song.name,
        artistName: song.artist,
        albumName: song.album,
        durationInMillis: song.duration_ms,
      },
    })),
  });
}

async function setup(envOverrides: Partial<Env>, previous: AppleTrack[] = [track("old-1"), track("old-2")]) {
  vi.resetModules();
  const worker = await import("../src/scrobbler");
  vi.setSystemTime(new Date("2026-10-23T12:00:00Z"));
  const values = new Map<string, string>([
    [KV_KEY_APPLE_DEV_TOKEN, "dev"],
    [KV_KEY_APPLE_USER_TOKEN, "user"],
    [
      "ledger:v1",
      JSON.stringify({
        version: 1,
        last_run_iso: "2026-10-23T11:59:00Z",
        snapshot_poll_iso: "2026-10-23T11:59:00Z",
        library_history_since_iso: "2026-10-20T00:00:00Z",
        previous_recent: previous,
        recent_scrobbles: [],
        stats: {
          total_scrobbled: 0,
          total_runs: 1,
          total_errors: 0,
          last_success_iso: "2026-10-23T11:59:00Z",
          last_error_iso: null,
          last_error_message: null,
        },
      } satisfies LedgerData),
    ],
  ]);

  const kv = {
    async get(key: string, type?: string) {
      const value = values.get(key);
      return value === undefined ? null : type === "json" ? JSON.parse(value) : value;
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
  };

  const env: Env = {
    ASCROBBLE_STATE: kv as KVNamespace,
    STATUS_AUTH_KEY: "status",
    ...envOverrides,
  };
  return { worker, env, saved: () => JSON.parse(values.get("ledger:v1")!) as LedgerData };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("scrobble targets", () => {
  it("fails fast with instant circuit trip when neither Last.fm nor ListenBrainz is configured", async () => {
    const { worker, env, saved } = await setup({});
    const fetchMock = vi.spyOn(globalThis, "fetch");

    const summary = await worker.pollAndScrobble(env);
    expect(summary.ok).toBe(false);
    expect(summary.error_message).toBe("no_scrobble_target_configured");
    expect(summary.circuit_open).toBe(true);
    expect(saved().stats.last_error_message).toBe("no_scrobble_target_configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("scrobbles in ListenBrainz-only mode without calling Last.fm", async () => {
    const { worker, env, saved } = await setup({ LISTENBRAINZ_TOKEN: "lb_tok" });
    const history = [track("new-song"), track("old-1"), track("old-2")];
    const lbCalls: unknown[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "api.music.apple.com") return appleList(history);
      expect(url.host).toBe("api.listenbrainz.org");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Token lb_tok");
      lbCalls.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "ok" });
    });

    const summary = await worker.pollAndScrobble(env);
    expect(summary).toMatchObject({ ok: true, detected: 1, accepted: 1, errors: 0 });
    expect(lbCalls).toHaveLength(1);
    expect(saved().stats.total_scrobbled).toBe(1);
    expect(saved().recent_scrobbles[0].track).toBe("new-song");
  });

  it("queues and retries failed ListenBrainz-only batches", async () => {
    const { worker, env, saved } = await setup({ LISTENBRAINZ_TOKEN: "lb_tok" });
    const history = [track("new-song"), track("old-1"), track("old-2")];
    let lbAttempts = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.host === "api.music.apple.com") return appleList(history);
      expect(url.host).toBe("api.listenbrainz.org");
      lbAttempts++;
      if (lbAttempts === 1) return new Response("down", { status: 503 });
      return Response.json({ status: "ok" });
    });

    const first = await worker.pollAndScrobble(env);
    expect(first.ok).toBe(false);
    expect(first.errors).toBe(1);
    expect(saved().pending_history_recovery?.plays).toHaveLength(1);
    expect(saved().history_recovery_notice).toContain("ListenBrainz");

    vi.setSystemTime(new Date("2026-10-23T12:01:00Z"));
    const retry = await worker.pollAndScrobble(env);
    expect(retry).toMatchObject({ ok: true, accepted: 1 });
    expect(saved().pending_history_recovery).toBeUndefined();
    expect(saved().stats.total_scrobbled).toBe(1);
  });

  it("scrobbles to Last.fm via the shared signing proxy without local API key/secret", async () => {
    const { worker, env, saved } = await setup({
      LASTFM_PROXY_URL: "https://proxy.example",
      LASTFM_SESSION_KEY: "sk_user",
    });
    const history = [track("proxy-song"), track("old-1"), track("old-2")];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "api.music.apple.com") return appleList(history);
      expect(url.toString()).toBe("https://proxy.example/scrobble");
      const body = JSON.parse(String(init?.body));
      expect(body.session_key).toBe("sk_user");
      expect(body.plays).toHaveLength(1);
      expect(body.plays[0].track).toBe("proxy-song");
      return Response.json({
        accepted: 1,
        ignored: 0,
        errors: 0,
        acceptedIndexes: [0],
        failedIndexes: [],
      });
    });

    const summary = await worker.pollAndScrobble(env);
    expect(summary).toMatchObject({ ok: true, detected: 1, accepted: 1, errors: 0 });
    expect(saved().stats.total_scrobbled).toBe(1);
    expect(saved().recent_scrobbles[0].track).toBe("proxy-song");
  });
});
