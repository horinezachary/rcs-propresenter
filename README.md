# ProPresenter

A [Rack Control Surface](https://github.horinetech.com/rcs-releases/) module for Renewed Vision
ProPresenter 7 (7.9.2 or later). It shows the live presentation as a filmstrip of slides with the live
and next slide marked, the playlist it came from, ProPresenter's timers and the stage display message,
and puts NEXT, PREVIOUS, the clear keys, timers and chosen macros and looks on the Stream Deck.

- **Slides**: the live presentation's slides in the order of its arrangement, as thumbnails, with LIVE
  and NEXT marked. The strip follows the live slide; arrows page through the rest. Below it, the text of
  the live and next slide. Tap a slide twice to show it.
- **Playlist**: the playlists (folders included) and the items of the one picked, with headers in their
  colours and the live item marked. Tap an item twice to show it from its first slide.
- **Timers**: every timer with its time left (or elapsed, or to a time of day), green while running,
  red when over. Start, Stop and Reset ask for a second tap.
- **Stage**: the message on the stage display now, with Hide, and the saved messages to pick and show.
- **Setup**: up to two ProPresenter computers, Allow controls, the version and computer name read from
  each, and which macros and looks go on the keys.

On a taller touchscreen (1920×1080) the filmstrip gets more rows and the live and next text more room.
The 1920×440 bar is unchanged.

The web view has the same pages, with a presentation browser (every playlist item's slides as
thumbnails, loaded as they scroll into view), timers with editable countdown durations, a text box for
writing and saving stage messages, and the key list for macros and looks. Commands there ask for a
confirmation, except NEXT and PREVIOUS.

## Stream Deck

| Key | Does |
| --- | --- |
| 1-5 | Macros and looks chosen in Setup. The current look reads LOOK · ON. With more than 5, key 5 pages |
| 6-10 | ProPresenter's timers with time left. Press to start or stop. With more than 5, key 10 pages |
| 11 | CLEAR ALL: every layer (slide, media, video input, announcements, props, messages, audio) |
| 12 | CLEAR SLIDE: the slide layer |
| 13 | Stage message: shows the one picked on the Stage page, or hides the one showing |
| 14 | PREVIOUS slide |
| 15 | NEXT slide. At the last slide, the next item in the playlist |

NEXT and PREVIOUS act on one press, as a clicker does. Every other key arms on the first press
(PRESS AGAIN) and acts on a second press within 3 seconds. With Allow controls off the keys read
VIEW ONLY.

On a larger deck (an XL, 8×4, or a Stream Deck + XL, 9×4) the top rows hold more macros and looks, the
rows under them more timers, and the bottom row starts with the computer switch (with two computers) and
ends with the five keys above. This needs controller 0.21.0 or later; older controllers show the 15-key
layout.

## Two computers

Setup takes up to two ProPresenter computers, for example the main and backup machines. The module reads
both all the time and shows one; the computer switch (in the header, and on the bottom row of a larger
deck) picks which. Keys and commands act on the computer shown.

## ProPresenter is the source of truth

Everything shown is read from ProPresenter and kept only in memory. State holds which computer is shown,
the key pages and the stage message picked for key 13; config holds the computers, the macros and looks
on keys, the saved stage messages and the Allow controls switch (off by default), so named saves carry
exactly those. ProPresenter's API has no login, so there are no secrets. Starting, restoring a save,
resuming after a power cut and reconnecting only read (opening the status stream is a read). Commands go
out only when someone presses a key or taps a button, and only with Allow controls on.

## What it reads and sends

ProPresenter's network API: turn it on in ProPresenter under Settings > Network, and set its port in
Setup (1025 is assumed when none is given). HTTP, no login.

| | Endpoints |
| --- | --- |
| Status stream | `POST /v1/status/updates` with `presentation/active`, `presentation/slide_index`, `status/slide`, `playlist/active`, `timers`, `timers/current`, `look/current`, `looks`, `macros`, `stage/message`, `status/layers` |
| Reads | `GET /version`; `/v1/playlists`, `/v1/playlist/{id}`, `/v1/presentation/{uuid}`, `/v1/presentation/{uuid}/thumbnail/{cue}`, and the endpoints above once at the start. Without the stream, all of them once a second |
| Slides | `GET /v1/presentation/active/next/trigger`, `…/previous/trigger`, `…/active/{index}/trigger`, `/v1/playlist/{id}/next/trigger`, `/v1/playlist/{id}/{item}/trigger` |
| Clear | `GET /v1/clear/layer/{layer}` |
| Stage | `PUT /v1/stage/message` (a JSON string), `DELETE /v1/stage/message` |
| Timers | `GET /v1/timer/{id}/start`, `…/stop`, `…/reset`; `PUT /v1/timer/{id}` for a new countdown duration |
| Macros, looks | `GET /v1/macro/{id}/trigger`, `/v1/look/{id}/trigger` |

Thumbnails are asked for only for slides on screen, a few at a time, and sent to the panel one per
message to stay under the 64 KB message limit.

The API was taken from Renewed Vision's published OpenAPI description (through the
`renewedvision-propresenter` package) and the Bitfocus Companion ProPresenter API module. **Nothing has
been tried against a real ProPresenter yet**, only the simulator. Things to check on a real machine: the
default port; that a slide's `index` (play order in the arrangement) is what the trigger takes and its
document position what the thumbnail takes; what `playlist/{id}/next/trigger` does at the end of an item;
that the status stream sends the current values when it opens; the `PUT /v1/timer` body; and the
thumbnail `quality` parameter. Ask before pointing a development build with Allow controls on at a show
computer.

## Develop

Node.js 22 or later, and a checkout of the main `rack-control-surface` repo, which holds the SDK
until it is published to npm.

```sh
# next to this folder: git clone …/rack-control-surface && cd rack-control-surface && npm install && npm run build
npm install            # links the SDK from ../rack-control-surface when it is there
npm run link-sdk -- C:\src\rack-control-surface    # or point at a checkout somewhere else (or set RCS_REPO)
npm test               # model and module tests against the simulator and the SDK's fake controller
npm run sim            # a simulated ProPresenter on 127.0.0.1:1025: 5 presentations, 3 playlists, 6 timers
npm run dev            # the rack simulator at http://127.0.0.1:5173/sim, web view at http://127.0.0.1:5174
```

Add `127.0.0.1` in the module's Setup and turn on Allow controls. Make the simulator act like a live
show with `curl 'http://127.0.0.1:1025/sim/next'` (the operator advances a slide),
`curl 'http://127.0.0.1:1025/sim/present?name=Welcome'` (another presentation goes live),
`curl 'http://127.0.0.1:1025/sim/silent?on=1'` (ProPresenter stops answering) or
`curl 'http://127.0.0.1:1025/sim/drop'` (the status stream drops). `npm run sim -- --no-stream` turns
the status stream off, so the module polls. `RCS_PRO_POLL_MS` polls faster during development.

## Releasing

Every merge to `master` (the default branch) is a release (`.github/workflows/release.yml`), versioned
from the PR title: `feat:` is a minor bump, `!:` or `BREAKING CHANGE` a major one, anything else a patch;
`[skip release]` skips it. The workflow tests, stamps the version into `module.json`, packs, signs and
publishes `propresenter-<version>.zip` and its `.sig` as a GitHub release here, where units find it
through the module index in [horinezachary/rcs-releases](https://github.com/horinezachary/rcs-releases).

It needs two Actions secrets:

- `RCS_SIGNING_KEY`: the module's private signing key, made with
  `node node_modules/@rcs/module-sdk/dist/pack-cli.js keygen`. Its public key is this module's entry in
  `index.json` in rcs-releases.
- `RCS_SOURCE_TOKEN`: a fine-grained token with Contents read-only on `rack-control-surface`, so the
  workflows can link the SDK from it. CI uses the tag in `package.json` `rcs.sdkRef`.

## Icon and colour

`assets/icon.svg` is a plain screen glyph drawn for this module, not ProPresenter's icon. The accent
colour (`theme` in `module.json`) is an orange close to ProPresenter's. ProPresenter is a trademark of
Renewed Vision. This module is not made or endorsed by Renewed Vision.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | The module backend: keys, views, config and the messages its UIs send |
| `src/computer.ts` | One ProPresenter: the status stream (or polling), what it read in memory, commands |
| `src/pro/client.ts` | HTTP requests, thumbnails and the chunked status stream |
| `src/pro/model.ts` | Parsers for ProPresenter's answers |
| `src/sim/propresenter.ts`, `src/sim-cli.ts` | The simulated ProPresenter |
| `ui/index.html` | The panel UI: Slides, Playlist, Timers, Stage, Setup |
| `web/index.html` | The web view's pages |
| `scripts/link-sdk.mjs` | Links `@rcs/*` from a main repo checkout |
