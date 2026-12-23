# Self-hosted browser chat

For a private, invitation-only website, follow [the Linux installation guide](HOSTED.md). Each website has its own accounts and history. The desktop pilot below has separate provisioning.

# Multiplayer in Blimp Dev

The release app opens the personal workbench. Multiplayer requires the separate Dev build and a provisioned account. A normal Dev window uses the account’s private server. Choose **Server → Open Shared Workspace…** for shared channels.

In **Workspace**, create a one-use invitation. A friend already signed in on this server chooses **Join workspace** in the rail. A device code signs in another device for the same account. Both flows leave private machine access unchanged. Public channels include workspace members. Private channels and direct session grants keep their existing audiences.

On a provisioned desktop, send **@astra** in a channel. The starter’s name appears beside the prompt. Matching names get their People tags. Channel prompts and visible replies are shared, including anything the model quotes from files. The terminal, approval prompts, file contents and unaddressed turns stay on the starter’s machine. A teammate can comment or select **Ask my Codex** for a separate answer using the shared discussion. This runs a text worker without project tools. The browser can follow and comment, and can ask only with an independently provisioned browser login.

## Check the app locally

Use Linux with Bun, zmx, Python 3, Node and Playwright Chromium installed for the app. Run these checks from the repository root with a disposable home. They use simulated providers.

```sh
(cd collaboration/desktop && bun assets.ts)
bun collaboration/phase5-check.ts
bun collaboration/phase5-check.ts --browser
bun collaboration/project-check.ts
bun collaboration/developers-check.ts
bun collaboration/everyday-check.ts
```

The last check covers the private workbench. Set `REFERENCE` to the absolute path of a release app’s built assets and `SHOTS` to an empty output directory to compare screenshots.

Project delivery requires the private Dev daemon’s `BLIMP_PROJECT_OWNER`, `BLIMP_PROJECT_WORKSPACE` and `BLIMP_PROJECT_PORT` settings. Leave them unset for personal use.

## Earlier standalone demos

For the persistent client, see [Blimp Dev · Private pilot](PILOT.md). The disposable Phase 3C instructions follow.

## Collaboration phase 3C · Share one development session

A separate, explicitly launched Bun service for server-local identities, workspace membership and human chat. It does not import personal Blimp, start an execution daemon, expose personal sessions, or change the desktop app. Existing personal startup creates no collaboration state.

## Run the disposable development demo

Use Bun, Python 3, zmx, Node 26 and the app's locked Playwright install with Chromium. From the repository root run `node collaboration/live-demo.mjs flight --check`. The check opens three isolated browser contexts, saves screenshots, then removes the service, development daemon, sessions and credentials. For manual use, omit `--check`.

1. Choose `flight` or `weather` in that command. Both run in a fresh development home. Only the selected source registers with chat. The local demo uses one OS account and trusted sample code. Processes with that same account can still read each other’s files. Use the separate identities below to test isolation.
2. Open the printed address in two fresh browser profiles. Open the printed owner file as Alex. Invite Riley from Flight club and redeem the code in the second profile.
3. In #general choose **Share session**, check the audience and click **Start sharing**. Riley chooses **Watch**. Both tasks run Python tests inside real zmx sessions. The **Simulated agent** label identifies scripted Blimp status hooks. No provider is signed in. Idle says nothing about the test outcome.
4. **Stop sharing** clears the view and invalidates its URL. The task and chat continue. Ctrl-C ends the manual demo.


### Connect an existing development session

Use only a dedicated development home and an already authorized, running session. Keep provider directories separate from personal Blimp. The trusted selector needs the development daemon socket at `daemon/blimpd.sock`, its adjacent token and the selected socket under `zmx` in that home. Give the service, signed-in owner client, selector, tasks and forwarder separate identities. Use a trusted supervisor to wire two private pipes. Never print or journal either pipe.

1. In the owner client, send `{"kind":"live"}` on stdin to `bun collaboration/main.ts request <loopback-origin> <owner-profile> POST /sources`. Use `fixture` for scripted hooks. This is the same device that will confirm sharing. The reply pairs one selector within 30 seconds. Pipe the reply to the selector and close its stdin.
2. Run `bun collaboration/live.ts <loopback-origin> <absolute-development-root> <zmx-name>` as the trusted developer. The selector uses the pairing ticket once on `/source`. Only the approving device can list this opaque source. The selector polls the daemon locally every 350 ms. It checks both socket identities before and after each read and pins the process ID and creation time. A missing or replaced source requires a new selection. Short changes can be missed.
3. Pipe selector stdout to `bun collaboration/forward.ts <loopback-origin>` under a separate identity with an empty environment and no other input. Use absolute executable paths and a trusted working directory. Keep the profile, source paths, token, provider homes and daemon sockets inaccessible to this identity.
4. Open the profile in the owner browser, choose the channel, review the audience and confirm. All current and future workspace members can watch. Only now does the pipe carry a one-use ticket for `/forward` and ordered, authenticated state changes. The ticket expires after ten seconds if unused. It cannot authorize other APIs. The server picks the device, source, workspace and channel from the approved share. Each share has a fresh HMAC key known only to the selector and service. The forwarder can delay or drop observations but cannot change them or reuse them in another share.
5. Watch shows working, waiting, idle or unknown. The service retains up to 60 changes in memory. Stopping, revoking the owner device or losing either socket ends the publication. Membership removal cuts off that viewer. Restarting the service discards all pairings and shares. Already viewed information can be retained by viewers.

**Provider check still needed.** The owner declares the source type. Authentication covers the selector’s observations. It does not establish provider identity or prove that a provider emitted a state. With a developer already signed in to their own isolated environment, pair their existing session as live and compare naturally occurring changes with the developer’s view. Stop sharing and verify that their task continues. Send no prompt, input or approval. No provider was used in the rehearsal.

## Watch a sample task

With Python 3, Bun, Node, the locked app dependencies and Playwright Chromium installed, run `bun collaboration/dev.ts --check`. This starts fresh state, a standalone publisher and two browser profiles, prints the capture directory and shuts down. For dependencies use `cd app && bun install --frozen-lockfile && bunx playwright install chromium`.

For a manual run, follow steps 1–3 below. Alex selects the destination workspace and channel, clicks **Share session**, reviews the audience and clicks **Start sharing**. Riley opens **Watch** and can keep chatting. **Stop sharing** invalidates the link. The sample keeps testing every four seconds. Switch back to the original channel to stop a share. Closing a viewer or leaving chat does not end the publisher.


The sample publisher is a separate process. It copies two trusted Python files to a temporary directory and runs the tests with an empty credential environment. Only running, rerunning, passed and failed are accepted. The title is fixed. No test logs, input, terminal, personal profile or AI integration. Local processes share an OS account, so use trusted code only. For a standalone service run `bun collaboration/fixture.ts <loopback-origin> <disposable-owner-profile>` separately before the browser demo. Use only the demo device, which also signs in to the browser.

The bearer-only publisher socket at `/publisher` gets a private per-connection session ID. Only that device can list it via GET `/sessions` or POST its `sessionId` to `/workspaces/:id/channels/:channel/shares`. GET there lists live cards. GET or DELETE a specific share by appending its public ID. Only the publishing device may stop it. Channel access currently means all current and future workspace members. The workspace socket carries invalidations only. Watch rechecks the device, membership, publisher and channel for each snapshot. The last 60 ordered results are held in memory for that publication only. Stop, loss of publisher access, publisher disconnect or service restart discard it. A lost connection clears the view on detection. Revocation cannot erase information already seen.

## Request test control

Riley chooses **Request test control**. Alex sees the requester on the card and can deny or allow reruns for 15 seconds. Only the requesting device can use **Run tests**. Alex can revoke immediately. The only action runs the same trusted sample again. Watch output stays read-only. No commands, project edits, login prompts, approvals or paid actions can be delegated.


POST to the live share's `/control` with action `request`. Pending requests expire after 30 seconds. The publishing device must supply the matching requestId for `deny`, `allow` or `revoke`. The approved device supplies it for `rerun`. Before execution the publisher claims a one-use offer on its own socket. The server checks that the same grant is still active and both devices still have access. The publisher checks the share, grant, claim and deadline locally before launching the fixed test process. Keep the service and publisher clocks synchronized. Revocation blocks further authorizations, including outstanding offers. A test already authorized and started can finish. No general agent control is enabled.

## Try the browser demo

Run `bun collaboration/dev.ts` from this checkout. It starts a loopback-only service with a fresh temporary database, two workspaces and an owner profile. Open the printed address in two fresh windows or browser profiles. Use a new window instead of duplicating a signed-in tab, since browsers can copy tab storage.

1. In the first window choose **Open a profile file** and select the printed owner file. On Mac use Shift-Command-G in the file picker to enter the path.
2. In Flight club choose **Invite**, then **Copy code**. In the second window enter a name and paste that code. The guest can see Flight club. Private hangar stays hidden.
3. Exchange messages in #general. Use **@** to choose a person by identity. A short identifier distinguishes duplicate names. The owner can add channels with **+**.
4. Navigate the guest window to a blank page. Send messages from the owner. Return to the demo address in the same guest tab to catch up. The blue badge counts other people's messages. Reading through the bottom in a focused window advances the position for that person across devices.
5. Choose **×** next to the guest and confirm removal. Their workspace clears and the owner can keep chatting. Use Ctrl-C in the terminal to remove the disposable server state.


The browser keeps its device credential in tab session storage. Sign out to clear that copy. Use only the trusted local demo origin and disposable profiles. Messages render as plain text. Mentions are human labels only. The server embeds the web assets at build time and has no personal daemon, file-serving directory, provider, SSH or execution routes.

For a repeatable browser check, install the app's locked dependencies and Playwright Chromium. With a **fresh** demo running, use `node collaboration/browser-demo.mjs <loopback-url> <owner-profile> <screenshot-directory>`. This uses two disposable Chromium contexts. It takes the guest offline and closes the socket to force a missed interval, then checks recovery, read state, removal and continued owner chat. Use a fresh workspace because the check creates #weekend and asserts exact message counts.

## Repeat the CLI demo

From this checkout, run:

```sh
bun collaboration/demo.ts
```

This creates temporary server state and separate owner/guest credential files, starts independent CLI processes, creates workspaces A and B, joins A, checks that B cannot be read or subscribed to, then removes the guest while both subscriptions are open. It checks that reads and reconnects fail and that the owner's subscription survives. All local demo processes and temporary credentials are removed on exit. No SSH, AI provider, subscription, or personal Blimp daemon is involved.

Run the acceptance suite:

```sh
bun test test/collaboration.test.ts
```

Run the existing personal authentication, pairing, and event checks plus the actual credential-boundary test with disposable homes and sockets:

```sh
python3 collaboration/check-personal.py
```

These personal checks require the existing `zmx` executable. The optional browser test is skipped when Chrome is unavailable. Set PLAYWRIGHT_BROWSERS_PATH to the existing Playwright browser cache before running the script to make Chromium visible inside its disposable home. The runner isolates the test home, provider folders, personal socket, and zmx socket directory.

## Local operation

Bun 1.4.3 was used for verification. The service and interactive demo have no added dependencies. Launch `bun collaboration/main.ts` without arguments to see command usage.

- `init <state-dir> <owner-name> <workspace-name> <new-profile-file>` creates the first owner/workspace locally and writes the owner credential to a new mode-600 file. The directory and SQLite file are mode 700/600. Existing identities prevent reinitialization, including after restart. There is no HTTP setup route.
- `serve <state-dir> <port>` binds only to `127.0.0.1`; port 0 chooses a free port. The startup line contains the URL only. Use one service process per database. Membership and device changes must go through that process's API so it can close live sockets.
- `request <url> <profile-file> <METHOD> <path>` sends the profile's credential in an Authorization header. POST reads a JSON object from stdin. Successful JSON replies go to stdout. An invite response contains its single-use secret; transfer it privately, not through logs or command arguments.
- `join <url> <new-profile-file> <name>` reads that invite JSON from stdin and saves a new device credential privately. The guest needs only the URL and invite. No SSH key or account on the host is used by the joining client.
- `watch <url> <profile-file> <workspace-id>` prints workspace events including chat text and a close notification. Treat this output as private. Credentials are headers, never URL parameters.
- Stop the service with SIGTERM or Ctrl-C. Preserve its state directory to retain identities. Client profile files contain bearer credentials; protect them like keys.

The client allows plain HTTP only on loopback. HTTPS/public access, account recovery, device pairing UI, and production deployment are later work. Losing every device credential currently requires local recovery; there is no remote ownership reset.

## API

API routes except new-user invite redemption and ticketed upgrades require `Authorization: Bearer <device-token>`. Device and invite secrets use 32 random bytes with separate prefixes. SQLite stores only SHA-256 hashes of those secrets. Device creation requires an existing valid device. JSON replies are not cacheable.

| Method and path | Access and result |
| --- | --- |
| POST /sources | Owner device. Accepts live or fixture and returns a one-use selector pairing ticket |
| GET /source | Selector socket. Requires the pairing ticket in a bearer header |
| GET /forward | Status-only socket. Requires the one-use publication ticket in a bearer header |
| GET /me | Identity, current device ID, and only joined workspaces |
| POST /workspaces | An existing workspace owner creates another workspace; body: `{"name":"B"}` |
| GET /workspaces/:id | Member; ID, display name, role |
| GET /workspaces/:id/members | Owner; member identities and roles |
| POST /workspaces/:id/invites | Owner; body: `{}` or `{"expiresInSeconds":3600}`; returns ID, secret, expiry |
| DELETE /workspaces/:id/invites/:inviteId | Owner; revoke invitation |
| POST /invites/redeem | No device required; body: `{"invite":"<secret>","name":"Guest"}`; returns identity, membership workspace ID, device and credential |
| DELETE /workspaces/:id/members/:userId | Owner; remove membership and close all affected subscriptions |
| POST /me/join | Redeem an invite with the current identity using `{"invite":"<secret>"}` |
| GET /workspaces/:id/people | Member. Returns only ID, display name and online state |
| GET /workspaces/:id/channels | Member. Each channel has an ID, name, readSeq and unread count |
| POST /workspaces/:id/channels | Owner. Send `{"name":"weekend"}` |
| GET /workspaces/:id/channels/:channel/messages?after=0 | Member. Up to 50 messages in sequence order, exclusive cursor and a more flag |
| POST /workspaces/:id/channels/:channel/messages | Member. Send `{"text":"hello","mentions":["<user-id>"]}`. Mentions are optional |
| POST /workspaces/:id/channels/:channel/read | Member. Send `{"seq":1}` to advance your own position to an existing message |
| POST /workspaces/:id/events | Member. Exchange a bearer header and `{}` for a single-use, 15-second browser ticket |
| GET /workspaces/:id/events | Read-only socket. Use the CLI bearer header or `?ticket=…` in a browser |
| GET /devices | Own active device IDs and names |
| POST /devices | Create another own device; body: `{"name":"Laptop"}` |
| DELETE /devices/:deviceId | Revoke own device; close all its subscriptions |

Invites default to 24 hours and allow 1 second through 7 days. One immediate SQLite transaction claims the invite and creates all identity rows. Expired, revoked, malformed, and used invites fail without creating users. Names are trimmed and limited to 80 characters. A workspace's owner cannot be removed.

Unauthorized workspace IDs, including nonexistent IDs, return the same 404 body. Only the owner can invite, inspect administrative roles or remove people. A removed member retains their server identity and valid device credentials but has no access to the removed workspace. Device revocation independently returns 401 on subsequent requests. Live subscriptions close with code 4001; each upgrade, open, event delivery, and incoming socket message checks current access. No personal event payloads or broadcast topics are shared.

Every workspace gets one #general, including workspaces created by Phase 1. The server assigns each message a per-channel sequence in the same SQLite statement that persists the author, name, text, time and validated mention snapshots. Text must be nonblank and at most 4,000 UTF-16 code units. The existing 8 KiB request limit also applies. Up to 20 mention IDs are accepted. Reads never move backwards. Fetching history alone leaves the position unchanged.

The socket sends ready, membership, presence, channel and message events. Read updates go only to devices of the reader. Presence tracks the first connection and last disconnection per person in a workspace. After ready, the browser pages forward from its last contiguous sequence and merges live messages by sequence. Opening a different channel starts from the beginning. This small development client keeps the entire open conversation in memory. There is no automatic send retry after an uncertain response.
