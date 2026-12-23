# Private Blimp for a household

One Linux service owns one SQLite directory and one HTTPS origin. Open the root URL or `/app` for the same Blimp renderer. A guest needs only the URL and an invitation. Everyone can chat without the desktop app, a shell, an AI account or a worker.

**Stage on an always-on home Linux machine first** if both browsers can reach it privately. Both test installations worked on one Linux host without a worker. Keeping household history away from an existing execution host reduces the impact of a deployment mistake. If home uptime or private connectivity is unreliable, use a separate service account and data directory on Urby. Leave its current pilot, proxy routes and execution services in place. Neither host was assessed for uptime or capacity.

Choose a dedicated hostname you control, who can reach it (home LAN or private network), and how to issue and renew a certificate trusted by both browsers. The examples use `household.example.org` and port 8443 for local staging. Replace the name in **both** examples. For private network use, bind nginx to the specific private IP, restrict it to that network and arrange private name resolution. For standard port 443, omit the port from the service URL. Keep the Bun listener on loopback. Use the intended final origin before enrolling devices. Changing it strands browser credentials and drafts at the old origin.

## Build once

From the checkout root on Linux with Bun and Node on PATH, run each line separately. Tested with Bun 1.4.3 and Node 26.7.0.

`bun install --frozen-lockfile && (cd app && bun install --frozen-lockfile && bun run build) && (cd collaboration/desktop && bun assets.ts)`

`bun build collaboration/main.ts collaboration/pilot.ts --target=bun --outdir dist/hosted && cp -R collaboration/desktop/dist dist/hosted/app`

Use a fresh output directory for each release. The deployable directory contains `main.js`, `pilot.js` and `app/`. Only the built browser assets belong in `app/`. Keep the release root owned by the operator and read-only to the service. Never place configuration, keys, backups or state under the browser assets.

## Stage a fresh installation

These are operator steps for an approved staging host. They assume systemd, a system-wide Bun at `/usr/local/bin/bun`, nginx with TLS, curl and the SQLite CLI. Use a new account and unused ports. Put the hostname's certificate chain and private key at the paths in [nginx.conf](deploy/nginx.conf), readable by the proxy master only.

1. Create the service identity and private storage.

   `sudo useradd --system --user-group --home-dir /var/lib/blimp-household --shell /usr/sbin/nologin blimp-household && sudo install -d -m 0700 -o blimp-household -g blimp-household /var/lib/blimp-household`

2. Install the build in an empty directory and the [service unit](deploy/blimp-household.service) with the chosen name, HTTPS origin and local address.

   `sudo install -d /opt/blimp/household && sudo cp -R dist/hosted/. /opt/blimp/household/ && sudo install -m 0644 collaboration/deploy/blimp-household.service /etc/systemd/system/`

3. In a private local terminal, initialize the owner and first workspace once. Replace the two quoted display names. Record the account ID privately. The command prints a short-lived code for one browser. Never put the code in a URL, command argument or service log.

   `sudo -u blimp-household /usr/local/bin/bun /opt/blimp/household/pilot.js init /var/lib/blimp-household "Owner" "Household"`

4. Start the new unit. A fresh database refuses to serve until the local owner exists. An initialized database refuses another bootstrap.

   `sudo systemctl daemon-reload && sudo systemctl enable --now blimp-household.service && curl -fsS -H 'Host: household.example.org:8443' http://127.0.0.1:18301/health`

5. On a dedicated staging proxy, include the example once under the nginx `http` block. The commands assume an existing `conf.d/*.conf` include. Validate before reloading. On a shared host, use an isolated staging proxy and check for listener conflicts before any live change.

   `sudo install -m 0644 collaboration/deploy/nginx.conf /etc/nginx/conf.d/blimp-household.conf && sudo nginx -t && sudo systemctl reload nginx`

   `curl -fsS --resolve household.example.org:8443:127.0.0.1 https://household.example.org:8443/health`

   Both checks should return `{"ok":true}`. Use the private CA with curl's `--cacert` option when needed. Verify the browser loads the instance name, then sign in with the device code.

For a second installation, copy the **same build**. Use a different hostname, certificate/key, service user, unit name, state and backup paths, and upstream port such as 18302. Duplicate only the nginx server block. Keep one service process per database. Initialize independently, even for the same display names. Never clone a database to start a second organization. There is no shared directory or account lookup.

## Invite, sign out and recover

Choose **Workspace → Create invitation**. Give the intended person the site address and code privately. They choose **Use an invitation**, enter their name and paste the code. It works once within 24 hours. Public history is visible immediately. For a private channel, add the person through its participant controls after they join. A new member receives no machine access.

Save the recovery code in a password manager on first sign-in. Add a passkey to sign in again on a device that has that passkey. This requires a browser and authenticator that support discoverable credentials and verification by PIN or biometrics. The [SimpleWebAuthn server](https://simplewebauthn.dev/docs/packages/server) checks the full HTTPS origin, the exact hostname as relying party, a single-use two-minute challenge and user verification. Use dedicated hostnames. Changing ports alone does not separate cookies or passkeys.

The hosted site keeps a host-only Secure, HttpOnly, SameSite=Strict session cookie for 30 days. [Cookie prefixes and attributes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie) restrict access to this cookie. Only the device ID is returned to the app. The server checks expiry and revocation on reads, writes and live delivery. **Workspace → Account & devices** lists signed-in browsers and passkeys, and lets you sign out another device or replace a recovery code. Signing out leaves drafts on that browser, scoped by origin and account. Use separate profiles on a shared device. The private pilot still uses its existing device credentials.

**Recover account** consumes the saved code, revokes all prior devices, passkeys and pending device codes, and shows a replacement code. Register a new passkey after recovery. If every device, passkey and recovery code is lost, verify the person offline and look up their account ID locally. Names can repeat. A new workspace invitation would create a separate identity.

`sudo -u blimp-household sqlite3 -readonly /var/lib/blimp-household/collaboration.sqlite 'SELECT id,name FROM users;'`

`sudo -u blimp-household /usr/local/bin/bun /opt/blimp/household/pilot.js device /var/lib/blimp-household ACCOUNT_ID`

Device codes expire after ten minutes. Issuing another invalidates the previous unused code. Revoke any lost device after signing in.

## Backup and rollback

Keep encrypted backups separately for each installation. On the server, use SQLite online backup so committed WAL changes are included. Pick a fresh filename each time. Run these commands in a private root shell.

`umask 077 && install -d -m 0700 /var/backups/blimp-household && sqlite3 -readonly /var/lib/blimp-household/collaboration.sqlite ".backup '/var/backups/blimp-household/before-upgrade.sqlite'"`

`install -d -m 0700 /var/backups/blimp-household/check && install -m 0600 /var/backups/blimp-household/before-upgrade.sqlite /var/backups/blimp-household/check/collaboration.sqlite && sqlite3 -readonly /var/backups/blimp-household/check/collaboration.sqlite 'PRAGMA integrity_check; SELECT count(*) FROM messages;'`

Require `ok` and an expected message count. Keep test restores off the network. A snapshot may revive revoked devices, removed memberships or consumed invites. Reconcile access changes before reopening. If uncertain, invalidate devices, invitations and enrollment codes on the **offline restored copy** and re-enroll verified users.

For a failed first staging, withdraw only the new virtual host, validate the proxy, disable and stop only the new unit, and retain the private data. For an upgrade, first save the old release, config and a verified snapshot. Stop the new unit, restore the prior release and config, and keep the current state if compatible. If a database rollback is required, preserve the entire failed directory including WAL files. Install the snapshot as `collaboration.sqlite` in a fresh 0700 directory owned by the service with file mode 0600. Never mix WAL files from different snapshots. A rollback loses writes since the snapshot. Check access, both health endpoints, sign-in and history before restoring traffic.

## Exposure and release limits

The `host` command allows only the browser chat routes, device and invitation redemption, membership controls, static assets and a minimal health check. It checks Host, rejects foreign origins and requires the configured Origin on writes and WebSocket upgrades. Live tickets travel in a WebSocket subprotocol and expire within 15 seconds. The proxy caps request bodies at 8 KiB and rate-limits per host and client IP. It disables request logging. Keep Authorization, WebSocket protocols, bodies, invitation values and URLs out of any upstream diagnostics.

Do not proxy the pilot, personal daemon, worker sockets or enrollment CLI. Hosted chat has no provider or execution connection. The separate desktop pilot can issue and claim single-use membership receipts. The claim checks owner, workspace, expiry, active device and current membership. A compatible private daemon must still verify its native grant and account binding. The stock 0.4.18 daemon lacks the Phase 20d account API and protocol 2 health contract. Preserve its update gate. Do not substitute the hosted listener for the provisioned desktop connection.

Keep this private. Before wider access, review abuse and storage limits, credential recovery, certificate renewal, monitoring without sensitive logs, and restore procedures. The service stores readable chat history and relies on trusted host operators. This rehearsal covered Chromium on Linux, including a phone viewport. Physical phones, Safari, internet exposure and live deployment remain untested.

## Repeat the private rehearsal

After the build, use Node 26, OpenSSL, nginx and the app's Playwright Chromium. Set `NGINX_BIN` to an absolute executable path if needed. Use a disposable home with the browser cache path preserved.

`env -i PATH="$PATH" HOME="$(mktemp -d)" PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright" NGINX_BIN="$(command -v nginx)" node collaboration/hosted-check.mjs`

The check packages both server commands, runs the sample proxy on a random loopback port, and trusts a temporary certificate only in its disposable Chromium profiles. It cleans up the profiles, processes and databases. The observed run used nginx 1.26.3, two hosts named `house.blimp.test` and `office.blimp.test`, owner Alex and workspace Common on both sites.

- The same 1280×800 profile held different owners, workspaces, messages, drafts and search results across a browser restart. The second site refused the first site's device, invitation and event ticket. The original site then accepted its invitation and ticket once.
- A separate 390×844 profile saw earlier public posts, exchanged live messages both ways, and could see private history only after a grant. Chat recovered after stopping and starting the household service. A shared thread accepted a human comment without offering a model.
- A wrong-origin upgrade, private routes, protected files and an oversized body were rejected. Another device revoked the guest. Household logout left Office signed in.
- The live SQLite backup opened on an isolated listener. Integrity was OK, both household channels were present and the Office message was absent.

Regression commands from the repository root, with an isolated home and browser cache as above, were `bun test test/collaboration*.test.ts`, `(cd app && bun test src)`, `bun collaboration/phase5-check.ts` and `bun collaboration/phase5-check.ts --browser`. The latter two exercise simulated desktop clients and providers. The unit was checked with `systemd-analyze verify` using the local Bun executable path. No system service was installed.

Both renderer builds and the packaged server build passed. The app suite passed 715 tests and the collaboration suite passed 51. Both four-profile desktop checks passed with a simulated protocol 2 daemon. The hosted check also forced a live refresh to overtake a new thread's creation response and verified the composer stayed open.
