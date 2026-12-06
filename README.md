# KaiTube Bridge

A tiny personal backend for the [KaiTube](https://github.com/pdyq/KaiTube)
KaiOS app. It talks to YouTube's private InnerTube API the way NewPipe does —
directly, with a real client identity, PO tokens minted server-side via
BotGuard — and exposes an Invidious-shaped JSON surface.

KaiTube uses the bridge as its primary backend when a Bridge URL is set in
Settings; public Invidious rotation remains the automatic fallback.

> **Not affiliated with Google or YouTube. For personal use.** Review the
> source and the underlying libraries before deploying.

## Deploy on Fly.io (recommended)

Fly keeps the machine always-on (no serverless cold starts), which matters
because the BotGuard attestation is expensive and would otherwise re-run on
every wake. Expect roughly $2–3/month for the smallest machine.

```sh
# 1. One-time: install the Fly CLI and sign in (https://fly.io/docs/flyctl/)
fly auth login

# 2. Edit fly.toml: set your app name and the region closest to you
#    (app = "kaitube-bridge" must be globally unique — e.g. "kaitube-bridge-xyz").

# 3. Create the app and set the shared secret (generate one: openssl rand -hex 16)
fly launch --no-deploy
fly secrets set BRIDGE_SECRET=<your-secret>
fly secrets set WARM_MINTER=1

# 4. Deploy
fly deploy
```

Verify: `curl https://<your-app>.fly.dev/<secret>/api/v1/search?q=rick+astley`
returns JSON, while the same URL without `<secret>` returns 401. Then set the
KaiTube app's **Settings → Bridge** to `https://<your-app>.fly.dev/<secret>`.

If the attestation VM runs out of memory (check `fly status`/logs), bump the
machine: `fly scale memory 1024`.

Note on IPs: Fly runs on shared datacenter IPs. If YouTube starts bot-gating
your deployment, switch regions or host the container on a home machine /
VPS instead — the app falls back to Invidious in the meantime.

## Run locally

Requires [Deno](https://deno.com) 2.x. The pinned dependency set is the
combination proven to run BotGuard under Deno.

```sh
deno task start
# listening on http://localhost:8001, no auth
```

With a secret and warm start:

```sh
BRIDGE_SECRET=testsecret WARM_MINTER=1 deno task start
```

Test the endpoints:

```sh
curl http://localhost:8001/api/v1/stats
curl "http://localhost:8001/testsecret/api/v1/search?q=rick+astley"
```

## API

Same shapes as Invidious, CORS `*` on every response. When `BRIDGE_SECRET` is
set, every route except the health endpoints must carry the secret as the
first path segment (`/<secret>/api/v1/...`).

| Endpoint | Description |
| --- | --- |
| `GET /` or `GET /api/v1/stats` | Health probe (always public) |
| `GET /api/v1/search?q=&page=&region=` | Video/channel search |
| `GET /api/v1/videos/{id}?region=` | Detail, related, progressive + audio streams |
| `GET /api/v1/latest_version?id=&itag=&region=` | Stream proxy: deciphered googlevideo passthrough with HTTP Range support |
| `GET /api/v1/trending?region=` | Trending; returns 501 while YouTube rejects anonymous trending requests |
| `GET /api/v1/playlists/{id}` | Playlist metadata + video items |
| `GET /api/v1/channels/{ucid}` | Channel metadata (title, avatar, subscribers, video count, description) |
| `GET /api/v1/channels/{ucid}/latest` | Latest channel uploads |
| `GET /api/v1/captions/{id}` | Caption track list |
| `GET /api/v1/captions/{id}?lang=en` | Transcript cues from the timedtext source |

## Reliability behavior

- PO tokens are minted per video; the minter re-attests automatically when the
  integrity token nears expiry or a mint fails.
- Sessions are evicted and recreated when YouTube answers with bot-check errors.
- `/api/v1/videos/{id}` responses are cached in memory for 15 minutes, so
  proxy requests and repeat opens are fast.
- `WARM_MINTER=1` runs the attestation at boot so the first request is fast.

## Other hosts

- **Any VM** (GCP e2-micro Always Free, Oracle A1, a home machine): run the
  container with Docker and put an HTTPS reverse proxy (Caddy) in front:

  ```sh
  docker build -t kaitube-bridge .
  docker run -d --restart unless-stopped -p 8001:8001 \
    -e BRIDGE_SECRET=<secret> -e WARM_MINTER=1 kaitube-bridge
  ```

- **Render free tier** works but sleeps after 15 idle minutes and wakes on a
  0.1 CPU, so the first video after each wake re-runs the attestation slowly.
- **Deno Deploy** is not recommended: it is being sunset in April 2027, and
  its short-lived isolates re-run the attestation constantly.
- **Cloudflare Workers** cannot run this workload (jsdom/`new Function`).

## Maintenance

When YouTube changes and videos start failing, bump the pins in `deno.json`
(`youtubei.js`, and `bgutils-js` if needed), run `deno task check`, and
`fly deploy`. The app falls back to Invidious while the bridge is down.

## Privacy

The bridge makes requests to YouTube on your behalf from wherever you host
it. It keeps no database and only logs request lines (secret redacted) to
stderr. The KaiOS app stores only your settings, follows, feed cache, and
watch history on the device.

## License

[MIT](LICENSE). Dependencies: `youtubei.js` (MIT), `bgutils-js` (MIT),
`jsdom` (MIT); versions pinned in `deno.json`/`deno.lock`.
