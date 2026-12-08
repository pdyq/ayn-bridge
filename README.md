# Ayn Bridge

A small public backend for the [Ayn](https://github.com/pdyq/Ayn)
KaiOS app. It talks to YouTube's private InnerTube API the way NewPipe does:
directly, with a real client identity, PO tokens minted server-side via
BotGuard, and exposes an Invidious-shaped JSON surface.

Ayn uses the bridge as its primary backend when a Bridge URL is set in
Settings; public Invidious rotation remains the automatic fallback.

> **Not affiliated with Google or YouTube.** Review the source and the
> underlying libraries before deploying.

## Security model (no shared secrets)

This bridge is a public service: there are **no credentials and nothing
secret embedded in the app or its URLs**. Abuse protection is layered:

- **Per-IP token buckets** on all API routes, with a tighter bucket for the
  stream proxy. Defaults (`RATE_LIMIT_PER_MIN=240`,
  `STREAM_RATE_LIMIT_PER_MIN=40`) are generous because mobile carriers put
  many users behind a few NAT IPs; tune per environment.
- **Global concurrency cap** (`MAX_CONCURRENT`, default 8) around all YouTube
  work, so one 512 MB machine and your YouTube IP stay alive under load;
  excess requests get `503` + `Retry-After`.
- **Whole-bridge rate ceiling** (`GLOBAL_RATE_LIMIT_PER_MIN`, default 600) in
  addition to the per-IP buckets, plus a separate cap on live stream transfers
  (`MAX_CONCURRENT_STREAMS`, default 8). `MAX_CONCURRENT` covers only the
  fetch-to-headers phase, so stream bodies need their own limit or a busy
  public instance can saturate the host uplink.
- **Validated regions**: `region` must be two letters, otherwise it falls back
  to `US`, and the Innertube session cache is capped, so junk values cannot
  grow the session pool.
- **Short-lived signed stream URLs**: each stream in `/api/v1/videos/{id}`
  carries a relative `proxyUrl` with `exp` and an HMAC `sig` over
  `videoId|itag|exp` (6 h TTL). The proxy rejects missing/tampered/expired
  signatures with `403`. The signature is a per-video capability token, not a
  credential, and it is never stored in the app: it is issued per request.
  Set `STREAM_SIGNING_KEY` (a random 64-hex string) so signatures survive
  restarts; otherwise a random per-boot key is used.
- For a public instance, put Cloudflare in front (WAF + edge rate limits), as
  in Hosting below.
- **Loopback by default**: the HTTP listener binds `127.0.0.1`, so only a
  local proxy (Cloudflare Tunnel, nginx, or a container) can reach it.
  Client-IP buckets read `fly-client-ip`, then `cf-connecting-ip`, then
  `x-forwarded-for`; those headers are only trustworthy while the port is not
  directly reachable. Set `HOST=0.0.0.0` only behind your own firewall or
  container network.

## Hosting

### Recommended: a residential host behind Cloudflare Tunnel

The bridge talks to YouTube directly, and YouTube bot-gates the player endpoint
on many shared datacenter IPs ("Sign in to confirm you're not a bot"). Run the
bridge on a home connection and publish it with a Cloudflare Tunnel: stable
HTTPS hostname, no open ports, no home IP in DNS, and Cloudflare's WAF and rate
limits in front. The tunnel needs a domain you control (about $10/year at
cost); a quick tunnel (`cloudflared tunnel --url http://127.0.0.1:8001`) is
useful for a smoke test but gets a random hostname.

The bridge binds `127.0.0.1` by default, so only the local tunnel can reach it.
Keep that default.

```sh
# 1. Run the bridge (keep it alive; e.g. a launchd service or Docker below)
WARM_MINTER=1 STREAM_SIGNING_KEY=$(openssl rand -hex 32) deno task start

# 2. Create a tunnel
#    Dashboard flow: dash.cloudflare.com -> Networking -> Tunnels
brew install cloudflared
cloudflared tunnel login
cloudflared tunnel create ayn-bridge
cloudflared tunnel route dns ayn-bridge ayn-bridge.example.com

# 3. Run it (or install it as a service)
cloudflared tunnel --config ~/.cloudflared/config.yml run ayn-bridge
```

`~/.cloudflared/config.yml`:

```yaml
tunnel: ayn-bridge
credentials-file: /Users/you/.cloudflared/<UUID>.json
ingress:
  - hostname: ayn-bridge.example.com
    service: http://127.0.0.1:8001
  - service: http_status:404
```

Verify: `curl https://ayn-bridge.example.com/api/v1/videos/dQw4w9WgXcQ`
returns streams. Set that URL as Ayn's default endpoint or a Custom one.

Add a WAF rate-limiting rule for `/api/v1/latest_version*` and a looser one for
`/api/*`; the bridge's own buckets are the backstop. Cloudflare sets
`CF-Connecting-IP`, which the bridge uses for those buckets. Do not enable
Managed Challenge or Bot Fight Mode: the KaiOS app cannot solve a JavaScript
challenge, so it looks like an outage.

Keep the host awake and logged in. For an always-on setup, use a Raspberry Pi
or mini PC with the container and a `--restart unless-stopped` policy:

```sh
docker build -t ayn-bridge .
docker run -d --restart unless-stopped -p 8001:8001 \
  -e STREAM_SIGNING_KEY=$(openssl rand -hex 32) -e WARM_MINTER=1 ayn-bridge
```

The image sets `HOST=0.0.0.0` so the container's proxy can reach the bridge.

### Alternative: Tailscale Funnel

Tailscale Funnel publishes a home bridge without opening ports, and its
`*.ts.net` hostname is free. It cannot use a custom domain and has no WAF or
edge rate limiting, so prefer Cloudflare Tunnel for a public deployment.

```sh
brew install tailscale
brew services start tailscale
tailscale up
tailscale funnel --bg 8001      # prints https://<machine>.<tailnet>.ts.net
```

Keep only one public ingress. Funnel and a tunnel both reaching the bridge mean
two paths that can forge proxy headers; turn Funnel off (`tailscale funnel
off`) once the tunnel is live.

### Cloud hosting (Fly.io): metadata only, playback often gated

Fly keeps a machine always-on (no cold starts), and search, channel,
playlist, and caption endpoints work fine. The **player endpoint is
frequently bot-gated on shared cloud IPs**, so video playback may fail
regardless of PO tokens. Use a residential host for playback.

```sh
fly auth login
# edit fly.toml: unique app name + nearest region
fly launch --no-deploy
fly secrets set STREAM_SIGNING_KEY=$(openssl rand -hex 32)
fly secrets set WARM_MINTER=1
fly deploy
```

`fly scale memory 1024` if the attestation VM runs out of memory.

### If videos return 403 "Sign in to confirm you're not a bot"

The bridge retries multiple client identities automatically. If playback
still fails on a cloud host, in order of effort:

1. **Move to a residential host** (above), the reliable fix, no account risk.
2. **Sign requests in with a burner YouTube account** (use a throwaway, not
   your main account; account risk is yours):
   ```sh
   fly secrets set YOUTUBE_COOKIE='SID=...; HSID=...; SSID=...; APISID=...; SAPISID=...; __Secure-3PSID=...; __Secure-3PAPISID=...'
   fly deploy
   ```
   Copy the full `Cookie` header from a logged-in youtube.com session; expect
   to refresh it periodically as cookies expire.
3. **Try another Fly region** (different egress IPs): `fly regions list`,
   then move the machine, e.g. `fly scale count 0 --region sin` and
   `fly scale count 1 --region sjc`.

Startup logs report `cookie auth: enabled/disabled` so you can confirm which
mode is active.

## Run locally

Requires [Deno](https://deno.com) 2.x. The pinned dependency set is the
combination proven to run BotGuard under Deno.

```sh
deno task start
# listening on http://127.0.0.1:8001 (set HOST=0.0.0.0 to reach it from the LAN)
```

Test the endpoints:

```sh
curl http://localhost:8001/api/v1/stats
curl "http://localhost:8001/api/v1/search?q=rick+astley"
```

## API

Same shapes as Invidious, CORS `*` on every response.

| Endpoint | Description |
| --- | --- |
| `GET /` or `GET /api/v1/stats` | Health probe (exempt from rate limits) |
| `GET /api/v1/search?q=&page=&region=&type=all\|video\|channel` | Video/channel search (optional type filter) |
| `GET /api/v1/comments/{id}?sort_by=top\|new&continuation=&region=` | Top-level comments, paged (~20 per page) |
| `GET /api/v1/videos/{id}?region=` | Detail, related, progressive + audio streams with signed `proxyUrl`s |
| `GET /api/v1/latest_version?id=&itag=&exp=&sig=` | Stream proxy: deciphered googlevideo passthrough with HTTP Range support (signed URLs only) |
| `GET /api/v1/trending?region=` | Trending; returns 501 while YouTube rejects anonymous trending requests |
| `GET /api/v1/playlists/{id}` | Playlist metadata + video items |
| `GET /api/v1/channels/{ucid}` | Channel metadata (title, avatar, subscribers, video count, description) |
| `GET /api/v1/channels/{ucid}/latest` | Latest channel uploads |
| `GET /api/v1/captions/{id}` | Caption track list |
| `GET /api/v1/captions/{id}?lang=en` | Transcript cues from the timedtext source |

## Reliability behavior

- PO tokens are minted per video and bound to the *same visitor data* as the
  InnerTube sessions (a fresh youtube.com page load supplies both), which is
  what keeps YouTube from bot-gating playback.
- The minter re-attests automatically when the integrity token nears expiry
  or a mint fails; sessions are rebuilt with the new visitor data.
- Sessions are evicted and recreated when YouTube answers with bot-check
  errors.
- Responses are cached in memory: videos 15 min, search 3 min, channel feeds
  5 min, channel info 30 min, playlists 15 min, captions 30 min, transcripts
  24 h, so repeated traffic across users stays cheap for YouTube and the app.
  Comments pages are not cached (their continuation cursor is bound to a live
  YouTube page); continuation tokens are kept in memory for 30 minutes and are
  retired after use.
- `WARM_MINTER=1` runs the attestation at boot so the first request is fast.

If videos still return 403 "Sign in to confirm you're not a bot" after a
redeploy, the host IP itself is likely flagged: try another Fly region or run
the container from a residential connection / VPS you control. Search and
`/api/v1/stats` can keep working while the player endpoint is gated.

## Other hosts

- **Render free tier** works for metadata but sleeps after 15 idle minutes and
  wakes on a 0.1 CPU, so the first video after each wake re-runs the
  attestation slowly. Playback is subject to the same cloud-IP gating as Fly.
- **Deno Deploy** is not recommended: it is being sunset in April 2027, and
  its short-lived isolates re-run the attestation constantly.
- **Cloudflare Workers** cannot run this workload (jsdom/`new Function`).

## Maintenance

When YouTube changes and videos start failing, bump the pins in `deno.json`
(`youtubei.js`, and `bgutils-js` if needed), run `deno task check`, and
`fly deploy`. The app falls back to Invidious while the bridge is down.

## Privacy

The bridge makes requests to YouTube on behalf of your users from wherever
you host it. It keeps no database and only logs request lines (method, path,
status, latency, client IP) to stderr. The KaiOS app stores only its own
settings, follows, feed cache, and watch history on the device.

## License

[MIT](LICENSE). Dependencies: `youtubei.js` (MIT), `bgutils-js` (MIT),
`jsdom` (MIT); versions pinned in `deno.json`/`deno.lock`.
