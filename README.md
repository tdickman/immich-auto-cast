# cast-immich

`cast-immich` displays Immich timeline, album, person, AI-search, event, or filtered photos on one or more Chromecasts while each receiver is confidently idle. A trusted-LAN dashboard provides independent source selection, live controls, configuration, history, and queues for every output. The service yields to paused, playing, buffering, external, and unknown sessions.

## Requirements

- CPython 3.13
- [`uv`](https://docs.astral.sh/uv/)
- Immich 3.x API key with `asset.read`, `asset.view`, `album.read`, and `person.read`
- Chromecast and service host on a network where mDNS and Cast traffic work
- A TCP relay address reachable by the Chromecast

## Install

```console
uv sync --locked
cp config.example.toml config.toml
chmod 600 config.toml
```

Start the service and open the dashboard locally at `http://127.0.0.1:8080/?password=VALUE`, using the value in `web-password`. It remains available in setup mode when `config.toml` is absent or invalid. The service generates `web-password` with mode `0600` on first start if it does not exist; you can create or replace that file with your own password before starting the service. A valid request authorizes that browser with a ten-year HttpOnly cookie, subject to browser retention limits. The password remains in the initial URL so Android home-screen shortcuts, which may use separate browser storage, retain authenticated access and renew the cookie whenever launched.

```console
export CAST_IMMICH_API_KEY='...'
uv run cast-immich --config config.toml
```

### Raspberry Pi service

On Raspberry Pi OS or another Debian-based systemd distribution, clone the repository and run the installer as your normal user:

```console
./scripts/install.sh
```

The installer installs system packages and `uv` as needed, creates the locked production environment in `.venv`, and installs an `immich-auto-cast.service` system service. The service starts at boot, runs as the checkout owner, and restarts after failures. It continues in dashboard setup mode if `config.toml` does not exist yet. Read `web-password` on the host to authorize an administrator browser.

The dashboard binds to `127.0.0.1:8080` by default. To make it available to devices on a trusted LAN, reinstall with an explicit bind address (do not expose it to an untrusted network):

```console
CAST_IMMICH_WEB_HOST=0.0.0.0 ./scripts/install.sh
```

Service operations:

```console
sudo systemctl status immich-auto-cast
sudo journalctl -u immich-auto-cast -f
sudo systemctl restart immich-auto-cast
sudo immich-auto-cast-update
```

`immich-auto-cast-update` performs a fast-forward-only pull from the branch's configured Git upstream, synchronizes dependencies from `uv.lock`, and restarts the service. Local configuration, installation identity, password, and state are ignored by Git and remain in the checkout. Re-run the installer if a release changes the systemd installation itself. Back up `config.toml`, `installation-id`, `web-password`, and `state.json`; restoring all four preserves dashboard access, configuration, ownership identity, pause/autocast settings, selected sources, recent-image exclusion, and bounded display history.

`network-online.target` only orders startup; it does not guarantee that Wi-Fi, Immich, or a Chromecast stays available. The application retries discovery and every operational Immich failure indefinitely with bounded cooldowns, while systemd restarts it after an unhandled process failure. Authorization and incompatible API responses are shown as attention conditions but continue retrying. On restart, the persistent installation ID lets the service recognize receiver metadata that still proves ownership, renew the same asset with a fresh relay URL, and continue yielding to external or ambiguous playback.

Confirmed relay URLs remain valid in memory during a running-process outage, but relay tokens and normalized photo bytes are deliberately not persisted. If the Pi restarts while Immich is also unavailable, the Chromecast may retain its decoded image but cannot reliably refetch the old URL. The service keeps retrying and renews that asset automatically once Immich returns. The selected source and recent-image exclusion survive restart; the prepared queue is rebuilt rather than persisted.

To use the dashboard from another trusted-LAN device, bind its separate management listener explicitly:

```console
uv run cast-immich --config config.toml --web-host 0.0.0.0 --web-port 8080
```

Keep the management port on a trusted LAN. The built-in server uses plain HTTP. Do not publish it on the public internet or an untrusted VLAN.

## Guest remote

**Upgrading from administrator QR codes:** replace `web-password` with a new random value and restart the service if anyone scanned an old QR code. This invalidates existing administrator cookies and links. Wait for a new photo before sharing the TV code.

1. Make the dashboard reachable on the trusted Wi-Fi as described above. Set `relay.advertised_host` to the LAN IP address of the service.
2. In **Settings → Rooms → Guest remote**, enable **Show guest QR code** for a room. Choose permissions, select any shared albums and save. You can show the code every few frames and add “Scan to control the slideshow”.
3. Scan the TV’s QR code to open its remote directly, or use **Copy guest link** below the dashboard’s room tabs. These links do not expire. Use the device picker at the top of the remote to switch TVs. Opening `/g` without a device resumes the current session or selects the first shared TV.

**Anyone who can reach `/g` can access every room with guest QR enabled, without a password or room code.** Keep the service on a trusted network. Each room has its own guest permissions. Guest sessions last two hours. Switching rooms replaces the session; leaving ends it. Restarting or replacing the service configuration ends all sessions. Guests can see the current photo, plus recent photos by default (including photos shown before they joined). Review the active slideshow and its recent history before sharing. The album list limits guest browsing and album changes; it does not filter the host’s slideshow. Album changes affect the whole room and persist until changed again.

**Guests with playback controls can display photos outside shared albums.** Under **Choose what to show**, enter any phrase (up to 200 characters) and tap **Search and show on TV**. Immich smart search uses the library accessible to the service account, even when no albums are shared. The search becomes the room’s slideshow source until changed. If smart search is unavailable or finds no eligible photos, the existing source stays selected.

Tap **Play** beside an album to switch the TV to it. Tap **Browse photos** to look inside without changing playback. **Show on TV** sends a specific photo from an album or the recent list. Tap a thumbnail to enlarge it, pinch or use Zoom, and swipe or use the arrow buttons to browse. Swiping the remote’s main photo changes the TV when controls are enabled. Hearts are shared counts for active guest sessions in that room and never change Immich favourites.

The remote follows the browser language (English, Spanish or French) and colour scheme. Installation depends on browser support and a secure context (HTTPS or localhost). On plain LAN HTTP, bookmark `/g` or use a home-screen shortcut. The remote requires a connection; photos are not cached for offline use.

The first valid configuration atomically creates `installation-id` beside the configuration. Persist this non-secret file across restarts so the service can recognize its own existing Cast session. `state.json` stores pause/autocast settings, selected sources, recent-image exclusion, and at most 10 confirmed display records; keep it beside the configuration and writable by the service.

## Photo presentation

Use **Settings → Rooms → Photo presentation** for each display. The setup form and example configuration start at 20 seconds per photo. Existing room intervals are preserved.

**Which resolution should I choose?** Use `720p` (1280×720) for Chromecast. [Google's Cast media documentation](https://developers.google.com/cast/docs/media#image_formats) specifies a 720p still-image limit. The default receiver does not tell this app the TV's native panel resolution or its effective still-image resolution. The TV's HDMI information screen reports the signal mode, which may already be upscaled. `1080p` (1920×1080) and `4k` (3840×2160) control the generated file size in pixels. They cost extra memory, bandwidth and rendering time, especially with PNG. The app uses Immich previews, so larger frames may also upscale the source.

Each `[[outputs]]` table accepts:

- `resolution`: `720p` (default), `1080p` or `4k`.
- `photo_fit`: `fit` keeps the whole image with black borders, `blur` fills the borders with a darkened, blurred copy, and `fill` crops from the centre to cover the frame.
- `pair_portraits`: when enabled, automatic rotation pairs a portrait with the first usable portrait among the next eight photos. Intervening photos stay in order. If no match is found within three seconds, the portrait appears alone. Captions, current-photo controls, history and replay refer to the left photo. Explicit next and seek commands show a single photo.
- `show_date` and `show_location`: independently toggle the capture date and location (both default to true). `show_device_time` adds the service host's local time at rendering; a paused frame keeps its original time. Guest metadata permissions are separate.
- The clock and captions use Lato with a soft corner fade. The Pi installer includes `fonts-lato`. On existing Debian installations, `sudo apt install fonts-lato` enables the same typography. Without it the renderer uses DejaVu Sans or Pillow's default font.
- `caption_size`: `small`, `medium` or `large`. `caption_position`: `bottom-right` (default), `bottom-left`, `top-right` or `top-left`. When the QR uses the same corner, the captions move to the other end of that side.
- `web_qr_every`: show the QR on the first frame and every N frames thereafter (1–100, default 1). The count resets on restart or reconfiguration. `web_qr_caption` adds the scan prompt. Both require `show_web_qr`; hiding the code between frames leaves guest access enabled.

## Configuration

- `immich.url`: Immich base URL reachable by the service.
- `outputs`: one or more `[[outputs]]` tables. Each has a stable URL-safe `id`, display `name`, Chromecast `uuid`, discovery/load timeouts, and its own rotation settings.
- `relay.bind_host`: local interface to listen on, normally `0.0.0.0`.
- `relay.advertised_host`: LAN address the Chromecast uses. Loopback and unspecified addresses are rejected.
- `outputs.interval`: seconds from confirmed display until the next selection for that output.
- `outputs.autocast_delay`: idle time before automatic casting, 30 seconds by default. The initial startup cast has no delay.
- `outputs.idle_debounce`: short status-stabilization setting retained for configuration compatibility.
- `outputs.load_timeout`: time allowed for media status to confirm a load.
- `outputs.video_max_duration` and `outputs.video_muted`: reserved video settings. Video selection is temporarily disabled; see [`docs/video-support.md`](docs/video-support.md).
- `outputs.show_web_qr`: enables guest access and overlays a room-specific QR code. Disabled by default.
- `outputs.guest_controls`: allow pause, resume, next, replay, library-wide smart search and shared album requests while the slideshow owns the TV (default `true`).
- `outputs.guest_history`: share recent photos (default `true`).
- `outputs.guest_details`: share capture date, city/region and Immich description when available (default `false`).
- `outputs.guest_albums`: comma-separated album UUIDs, empty by default.
- `outputs.web_qr_size`: QR module scale from 1 (tiny) through 6 (largest), defaulting to 2 and supporting fractional values such as 1.25 or 1.5.
- `outputs.web_qr_position`, `outputs.web_qr_inset_x`, and `outputs.web_qr_inset_y`: per-output corner and insets in 1280×720 coordinates. Insets and QR size scale with render resolution.
- `outputs.web_qr_opacity`: translucent QR surround opacity from 0% through 100%, defaulting to 75%. At 0%, the surround disappears while the QR core remains opaque black-on-white.
- `outputs.web_qr_lossless`: encode QR-bearing frames as lossless PNG for sharper scanning at the cost of higher bandwidth and memory use. Disabled by default.
- `outputs.web_qr_quiet_zone`: white border around the QR in module units, from 0 through 8. The QR standard recommends the default of 4; reducing it can make scanning less reliable.

The dashboard validates and atomically rewrites the complete TOML configuration. Concurrent stale saves are rejected. Legacy `[chromecast]` plus `[rotation]` files load as a single `default` output without being rewritten until a save. New saves always use `[[outputs]]`. A blank API-key field preserves the file key. When `CAST_IMMICH_API_KEY` is set, it remains authoritative and browser replacement is disabled.

Changing the Immich server origin requires entering a replacement API key in the same save, preventing a stored credential from being forwarded to a different host. The installation identity path becomes immutable after initial setup and must remain relative to the configuration directory.

### Management API

The dashboard uses same-origin JSON endpoints under `/api`. Status, config, discovery, albums, and people are shared. Output operations are scoped under `/api/outputs/{output_id}` for source, seek, reconnect, controls, history, and current/upcoming/history thumbnails. Mutation clients must first read the CSRF token from status/config, then send the exact page `Origin`, `Content-Type: application/json`, `X-Cast-Immich-Request: 1`, and `X-CSRF-Token`. Configuration writes include the current revision; controls include a stable request ID for idempotency. Command responses echo the request ID, command, outcome, and resulting sanitized status.

The selected source can be the normal timeline, an album, a detected person, an Immich AI search term, an event collection, or a date/location filter. Event collections include photos from this day in prior years, favorites from the last 90 days, the previous calendar month, the current season in prior years, and photos of a selected person from the last 365 days. Date bounds are inclusive; city, state/region, and country filters use Immich's metadata fields. Active sources remain image-only. Trashed, archived, offline, video, and audio assets are excluded. Images are normalized before relay and include their capture date beneath the location when Immich provides it. Each output can optionally show the service device's local time above that metadata. Video selection is visibly disabled in the dashboard and rejected by the management API pending a compatible transcoding design.

In either the dashboard or guest search field, separate phrases with `OR` to mix photos matching any phrase. For example, `snowy mountains OR sandy beaches` runs two Immich smart searches and shuffles the combined results, counting each photo once. The operator is case-insensitive and needs spaces on both sides.

Each room works through successive pages of search results independently. When every eligible match is recent, the slideshow reuses older photos first and skips photos already in the upcoming queue.

Eligible random-search results are retained per source and consumed before Immich is queried again. The pool refills at a low-water mark so the 10-photo queue stays populated without running PostgreSQL's random ordering for every rotation. `On this day` cycles through the matching photos already found after every unique photo has been shown; unavailable assets are removed from that cycle.

## Network

Chromecast discovery uses multicast DNS on UDP 5353. The host also needs outbound Cast connectivity to the device (normally TCP 8009), outbound HTTP(S) to Immich, and the Chromecast needs inbound TCP access to the configured relay port (8787 in the example). Put both devices on the same subnet where possible and disable Wi-Fi client isolation. Permit the relay port from the Chromecast network and, only for trusted clients, the management port (8080 by default) through the host firewall. No inbound management rule is needed while it remains bound to `127.0.0.1`.

The receiver fetches each media item itself. `127.0.0.1`, an isolated container address, or a hostname unavailable to the Chromecast will not work. Host deployment is recommended. If containerizing later, use host networking so mDNS discovery and the advertised relay address remain valid.

## Safety Model

The service owns a session only when versioned media metadata contains its persistent installation ID, a load ID, and the exact current content URL. It requires fresh receiver and media observations before loading. This receiver reports displayed still images as paused, so paused media is retained and controllable only when those complete ownership markers match; all externally paused media remains protected from slideshow controls. The built-in Backdrop receiver is considered idle only when it reports no media session or content; unknown apps and other Backdrop combinations are protected. The dashboard's explicit Stop cast action is the exception: after a fresh status check, it disables autocast, stops media, and terminates any active Cast app on that output.

Chromecast does not provide an atomic “load only if still idle” operation. A user can start playback in the small interval between the final status check and `LOAD`; this is an unavoidable best-effort race. The service minimizes it and never sends a compensating stop, because that could stop the user's new media.

Pause cancels timers and unsent image preparation but leaves current receiver media untouched. Turning autocast off sends `STOP` only after fresh positive ownership; it cannot stop external, unknown, or ambiguously owned media. Turning autocast on also enables automatic rotation and casts immediately when the receiver is idle. After later idle transitions, the dashboard counts down the configured delay before casting again.

## Operations

Logs are structured JSON. API keys, Cast relay URLs, and thumbnail credentials are not logged or returned by management JSON. `SIGINT` and `SIGTERM` stop scheduling, close discovery and HTTP resources, and leave displayed media untouched. Discovery and Immich failures use indefinite bounded retry/cooldown behavior. Unexpected coordinator termination exits the process so its service manager can restart the complete graph. Failed configuration activation restores the previous persisted and active revision.

Troubleshooting:

1. Confirm `relay.advertised_host:port` is reachable from another device on the Chromecast network.
2. Confirm UDP 5353 multicast is not blocked and client isolation is off.
3. Confirm the UUID rather than the friendly name is configured.
4. Confirm the Immich key has `asset.read`, `asset.view`, `album.read`, and `person.read`.
5. Confirm the API-key user has eligible timeline images.
6. If the dashboard is remote, confirm `--web-host` is a reachable trusted-LAN interface and TCP port 8080 is allowed only from that LAN.

## Development

```console
uv sync --all-groups
uv run pre-commit install
uv run pytest -m 'not hardware'
uv run ruff check .
uv run ruff format --check .
uv run mypy
```

The pre-commit hooks automatically apply Ruff lint fixes and formatting to staged Python
files. If a hook changes a file, review and stage the result before committing again. Run
`uv run pre-commit run --all-files` to check the entire repository locally.

The opt-in hardware discovery smoke test is read-only:

```console
CAST_IMMICH_TEST_CHROMECAST_UUID='...' uv run pytest -m hardware
```

Loading from the relay should be validated manually on the target model before unattended use, including observed idle/Backdrop states and whether that firmware sends byte-range requests. Also validate duplicate-name discovery, next, explicit owned-media stop, reconnect, and relay changes against the target firmware.
