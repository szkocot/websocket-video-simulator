# WebSocket Video Simulator

A small, standalone H.264 video source for browser/WebSocket development and LAN tests. It can generate a looping silent test pattern or stream a local, pre-encoded H.264 Annex B clip. No camera, goggles, device firmware, external video service, desktop forwarding bridge, or re-encoding during transmission is required.

- Native binary WebSocket transport; one H.264 access unit per message.
- Optional **experimental TinkerGlass Screen Cast v5 fixture** for compatible viewers.
- Configurable dimensions, frame rate, synthetic bitrate, peer addresses, origins and client limit.
- Explicit access allowlists, bounded incoming commands, source size, send backlog and session lifetime.

## Getting started

Requires Node.js 20+ and, only for generating synthetic clips, FFmpeg with libx264.

```sh
npm ci --ignore-scripts
npm test
npm start -- --help
npm start -- --origin http://127.0.0.1:8000
```

By default the simulator generates a four-second 1280×720, 30 fps test pattern, then loops it on `ws://127.0.0.1:47803/video` with subprotocol `h264-annexb.v1`. Its target encoder bitrate is 6 Mb/s; actual video payload varies. The CLI logs its actual URL, clip size, and approximate payload bitrate. Stop it with Ctrl+C.

A minimal local Node client can receive and inspect frames (it must send the explicitly allowed Origin):

```sh
node --input-type=module -e '
import WebSocket from "ws";
const ws = new WebSocket("ws://127.0.0.1:47803/video", "h264-annexb.v1", {
  origin: "http://127.0.0.1:8000"
});
let frames = 0;
ws.on("message", data => {
  console.log("Annex B picture", ++frames, data.length, "bytes");
  if (frames === 30) ws.close();
});
ws.on("error", console.error);
'
```

In a page served from the same **allowed origin**, use the native browser WebSocket API, set `binaryType = "arraybuffer"`, and pass complete access units to a decoder such as WebCodecs. At startup, wait for an IDR with SPS/PPS, derive the AVC codec string from SPS, and configure the decoder before submitting keyed and delta chunks. Raw mode sends no dimensions, timestamps or metadata: the client must know its configured source parameters. Serve your test page over HTTPS or loopback for WebCodecs support.

## Options and local source files

`npm start -- --help` prints all options. Example:

```sh
npm start -- --origin http://127.0.0.1:8000 \
  --mode raw --size 1920x1080 --fps 30 --bitrate 12000 \
  --clip-seconds 4 --clients 1 --duration 60
```

Use a local `.h264` file with access unit delimiters (AUD), SPS/PPS and IDR at the start:

```sh
npm start -- --origin http://127.0.0.1:8000 \
  --input ./my-clip.h264 --size 1920x1080 --fps 30
```

An example of preparing an Annex B test clip from a local video you own or have permission to use (audio is omitted):

```sh
ffmpeg -i local-video.mp4 -t 4 -an -sn -dn \
  -vf 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2' \
  -r 30 -pix_fmt yuv420p -c:v libx264 -preset ultrafast -tune zerolatency \
  -x264-params 'aud=1:repeat-headers=1:bframes=0:keyint=30:scenecut=0' \
  -f h264 my-clip.h264
```

Supply the matching dimensions and FPS. The raw input's parameters are not inferred from SPS. A file is limited to 32 MiB/600 pictures, and each picture to 2 MiB. Beginning with an independently decodable key picture ensures the loop can restart cleanly. The generator is capped at up to eight seconds, 1920×1080 at 60 fps, a 20 Mb/s encoder target and a 30-second execution budget. Source material is local; the simulator never downloads videos.

## Access and LAN operation

The default is loopback-only. You must provide at least one exact `--origin` (scheme, hostname and optional port; no trailing slash/path). Different hosts, ports, unknown subprotocols, paths, Origin-less clients and non-allowlisted callers are rejected.

For a deliberately scoped LAN experiment, supply **the simulator's own private IPv4** with `--bind` and **the viewer machine's private IPv4** with `--peer`; both are required for non-loopback operation. For example, replace the example values below with the two addresses you control:

```sh
npm start -- --bind 192.168.10.2 --peer 192.168.10.3 --port 0 \
  --origin https://viewer.example --mode tinkerglass --size 1920x1080 --fps 30
```

If the machine already has an explicitly known mDNS hostname, add `--host-alias synthetic-peer.local` to accept that exact Host header on the same bound port. No mDNS advertisement or discovery is performed; the browser/OS must resolve that existing hostname. The IP-only Host policy remains the default.

This does not expose a WebSocket listener on all interfaces. Up to 16 exact origins and peers can be specified by repeating their flags. The default one concurrent client may be increased to at most four. The session lifetime is bounded (1–300 seconds) and a slow consumer is disconnected rather than queued indefinitely. No compression, remote file selection, device discovery or forwarding is performed. **Plain ws is not encrypted. IP and Origin allowlists are not authentication or protection against a hostile LAN.** Use isolated trusted test networks only; do not expose this service to the internet or use it for sensitive video. An HTTPS page's browser may request local-network access. Respect denial and do not weaken browser security settings.

## Protocols

### Raw H.264 (default)

- Request path: `/video`, required subprotocol: `h264-annexb.v1`.
- Server sends binary messages containing complete Annex B H.264 pictures at the configured nominal rate.
- Each source loop starts at an IDR with SPS/PPS; subsequent key and delta pictures are unchanged.
- Receive-only mode, no app-level client messages. Standard WebSocket control frames are supported.
- No timestamps; no metadata; no audio.

### Experimental TinkerGlass-compatible fixture

Path `/v1/cast`, required subprotocol `tg-screencast.v5`. This is an independently implemented test interoperability mode based on the public [Screen Cast wire protocol](https://github.com/tinkerglass-org/tinkerglass-mod-screencast#wire-format) and inspired by [issue #3](https://github.com/tinkerglass-org/tinkerglass-mod-screencast/issues/3). It is **not** an official TinkerGlass protocol extension or device implementation. A compatible experimental client is required; stock goggles and the stock viewer do not implement this direct transport yet.

One binary WebSocket message wraps one complete Screen Cast record:

```text
u32 big-endian size (tag + body)
4 ASCII bytes tag
body of size - 4 bytes
```

| Direction | Tag | Body (big-endian integers) |
| --- | --- | --- |
| Client → server | HELO | u32 version=5, u32 nonce, u32 format=0 or 1, u32 scale=0, u32 fps=0 |
| Server → client | INFO | u32 version=5, u32 echoed nonce, u32 width, u32 height, u32 fps, u32 pixfmt=1 |
| Server → client | FRAM | u64 provider monotonic microseconds, u32 sequence, Annex B H.264 access unit |
| Client → server | PING | u64 client timestamp |
| Server → client | PONG | u64 echoed client timestamp, u64 provider monotonic timestamp |
| Server → client | STAT | u64 provider timestamp, eleven u32 values: interval ms, produced, sent, dropped, queue, payload bytes, minimum frame, maximum frame, key count, mean lag μs, maximum write μs |
| Client → server | QUIT | empty (after INFO) |
| Server → client | DONE | UTF-8 session-ending reason |

STAT reports simulated video generation/sending; within this fixture dropped frames, queue depth, lag and maximum write time are zero placeholders, not hardware measurements. Actual receiver drops and interconnect throughput must be measured independently; a slow session terminates. Only H.264 is implemented. No NV12, repeated HELO, TCP/USB device service, pairing or authorization beyond the experiment's allowlists. The HELO nonce is correlation data, not a credential.

## Verification

The standalone test suite covers configuration and local allowlists, invalid/oversized input, byte-identical raw mode, Screen Cast-compatible message handling, bounded client count, CLI help and real synthetic FFmpeg generation (the FFmpeg-specific test is skipped when unavailable).

A separate host experiment used this simulator on an unprivileged Debian 13 LXC, with the real cached experimental PWA on a different Mac via Wi-Fi/LAN. Brave received 356 consecutive 1920×1080 H.264 frames and rendered all 356 in 11.99 seconds: 29.69 fps, 13.29 Mb/s payload, zero sequence gaps and zero viewer-reported drops. Denied browser local-network permission blocked video, granted permission enabled it, and QUIT reached the simulator. The published Pages origin was deliberately made unreachable after the app was cached. These are synthetic LAN measurements, not firmware, goggles, antenna, Wi-Fi-radio or production safety measurements.

## License and dependencies

MIT; see [LICENSE](LICENSE). The simulator is independent new code. No TinkerGlass project sources, proprietary firmware, or recorded videos are included. The only runtime npm dependency is [ws](https://github.com/websockets/ws), MIT-licensed. An optional installed FFmpeg executable generates silent synthetic images; FFmpeg itself is not shipped with this repository. Different FFmpeg builds have their own licensing terms.
