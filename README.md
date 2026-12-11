# 🚲🎶 BBBeats

*Bike Bus Beats*

Plays the same music on many phones, each connected to its own Bluetooth speaker, in sync, for the Friday bike bus.

* **One shared list** of songs. Anyone in the group can add, skip or reorder. The list is saved on the server and only changes when someone changes it.
* **Tight sync.** Every phone syncs its clock to the server, downloads the whole song, and schedules it to the millisecond with the Web Audio API. A drift check runs twice a second and corrects any phone that slips more than ~20 ms.
* **Per-speaker delay** to cancel Bluetooth lag. You can adjust it by ear (±10/±50 ms buttons, from any phone) or…
* **🎤 Auto-sync with microphone.** One "listener" phone records while each speaker plays a short chirp in its own time slot. A matched filter finds every chirp to within about a millisecond and fixes each speaker's delay. Only relative timing matters, so the listener's own mic latency cancels out.
* **🥁 Click track** so you can check the sync by ear.
* No app to install. It's a web page, so iPhone and Android both work. No dependencies: one Node file.

## Using it on Friday

1. One person taps **📱 Invite** and everyone scans the QR code (or opens `https://bbbeats.fly.dev/#bikebus`), connects their phone to its Bluetooth speaker, and taps **Join**. Give each phone a name like "Sam's red speaker".
2. **Line up the speakers** (Speakers tab): put all the speakers together, turn them up, and have a parent whose phone is *not* connected to a speaker tap **Auto-sync with microphone → Start**. It takes about 10 seconds. Run it a second time; every number should be close to 0.
3. Press ▶. Keep screens on: the app asks the phone to stay awake, but locking the phone stops its audio.

Tips
* The delay is saved per phone and speaker. If a kid swaps speakers, re-run auto-sync.
* Speakers spread 30 m apart along the bike bus will always sound slightly "off" to someone in the middle, because sound travels about 3 ms per metre. That's physics, not the app.
* iPhone: if there's no sound, check the volume and that the phone is not in Low Power Mode. Tap the screen once (iOS sometimes needs a tap to resume audio).

## Music: why not Spotify or Apple Music?

Unfortunately neither can work for this, which is probably also why Beat Sync broke:
* A Spotify or Apple Music account can only stream to **one device at a time**. Start it on a second phone and the first one stops.
* Their web players (Spotify Web Playback SDK, MusicKit JS) are DRM-locked. A web page can't read the audio samples, so it can't schedule them precisely across phones, and the terms forbid rebroadcasting.
* Remote-controlling separate Spotify accounts on each phone only gets within ~0.2–1 s. That's audible echo, and every phone needs its own Premium account.

So this app plays **audio files you upload** (MP3, M4A/AAC, WAV, OGG, FLAC). Good sources: songs bought from iTunes/Amazon (DRM-free), Bandcamp, kids' music sites that sell MP3s, or free/royalty-free tracks. Songs stay in the **Songs** tab for every future Friday. (Apple Music and Spotify *downloads* are DRM-protected and won't upload.)

## Running it

You need Node 18+ and **HTTPS**, because phones only allow the microphone, wake lock and audio features on secure sites.

Local test:
```bash
node server.js          # http://localhost:8080
```
To try it with real phones from a laptop before deploying: `npx cloudflared tunnel --url http://localhost:8080` gives you a temporary https link.

### Deploy to Fly.io (works from your phone)

Fly.io runs it for roughly $1–2/month: a 3 GB disk for the songs, and the server sleeps when nobody's connected. Every push to `main` redeploys automatically.

1. Sign up at **fly.io** (it asks for a card).
2. On fly.io, open **Account → Access Tokens** (fly.io/user/personal_access_tokens), create a token and copy it.
3. In this GitHub repo: **Settings → Secrets and variables → Actions → New repository secret**. Name it `FLY_API_TOKEN` and paste the token.
4. Go to **Actions → Deploy to Fly.io → Run workflow**. The first run creates the app and its disk, then deploys (about 2–3 min).
5. Open **https://bbbeats.fly.dev** and tap **📱 Invite** to show the join QR code.

If the name `bbbeats` is taken, the first run fails at "Create the app". Add a repository **variable** (same Settings page, Variables tab) named `FLY_APP` with another name such as `bbbeats-yourschool`, and run it again. The link becomes `https://<that name>.fly.dev`.

Want a different region? Edit `primary_region` in `fly.toml` *before* the first run.

### Other hosting

Run it on any small VPS or a Raspberry Pi with `PORT=8080 DATA_DIR=/var/lib/bbbeats node server.js` behind Caddy, which sets up HTTPS for you.

Anyone with the link can control the music. Keep the link within the bike-bus parents.

## How the sync works (for the curious)

* `serverNow = performance.now() + offset`. The offset comes from the lowest-round-trip of many `/api/time` pings, refreshed every 20 s.
* The server's playback state is `{index, startAt}`: song position `p` should come out of every speaker at server time `startAt + p`.
* Each phone maps that to its own audio clock using `AudioContext.getOutputTimestamp()` (which includes the OS output buffer) plus its per-speaker delay `trim`, then calls `source.start(when, offset)`.
* Calibration: chirp = 50 ms, 1.5→7 kHz sweep; 2 rounds with irregular spacing; FFT cross-correlation; a speaker counts only if both rounds agree within 12 ms. New delay = old delay + (measured lateness − median lateness).
