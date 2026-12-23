# Private rehearsals

Keep owner profiles out of the task environment. For a private host rehearsal, run signed-in browsers under a separate host identity with the disposable profile supplied by systemd. This avoids copying a bearer credential into the local workspace. Use the SSH forward for unsigned access checks and retrieve the screenshots separately.

Resolve executable paths before launching a child with an empty environment. Handle spawn errors inside the supervisor's cleanup scope so a missing executable cannot orphan the disposable zmx tasks.

For separate Linux task and selector identities, the daemon must own its real zmx directory and be able to create its own logs there. Check both sessions through the disposable daemon before pairing. Keep the daemon alive independently when the selector exits so the post-stop check can verify the original socket.

For the rootless Dev check, start zmx and its daemon in the same long-lived PID namespace. A one-shot Bubblewrap invocation tears down the detached task when it exits. Mount the root package manifest alongside the daemon source. Verify both rows through the daemon before pairing.

# Multiplayer product boundary

Build the multiplayer experience in the existing Blimp app. Start with its workspace rail, channel sidebar, session thread and composer. The standalone pilot is a test harness for accounts, permissions and transport. A second chat interface or separate Watch panel does not demonstrate the intended experience.

Verify the flow in the actual app with two identities. Preserve existing model, file and session references. A person mention must resolve to a workspace member and must never silently grant access to a private session or send a human message to a model. Keep personal mode unchanged.

Test a typed model mention from a public channel against a real project session in the app. Verify one entry in the channel feed and sidebar after reload, plus a follow-up reply from a second profile. The machine running the model stays private even when the conversation belongs to a channel.

For React profile tests that fulfill app assets through Playwright routing, grant local-network-access only in the disposable test contexts. Chromium can otherwise reject even a loopback collaboration WebSocket. Drain outstanding routes before closing each profile. Check the rendered guest header and sidebar for internal identifiers, as well as checking the network for private data.

On the pilot host, keep disposable provider executables on an executable filesystem under the private rehearsal release. The runtime mount can hold Unix sockets but can refuse to execute a stand-in there. Verify a complete request and reply across each systemd socket before switching the live service. Check the target Mac's actual process and both established connections after launch. A successful return from `open` alone does not prove the app started.

Browser enrollment returns HTTP 201 and consumes the one-time code. Put disposable device revocation in the cleanup path as soon as the response arrives, even when a later assertion fails. Keep rollback copies root-only. Pass the verified account and workspace identifiers to the service user separately so it never needs backup access.

The personal home sidebar and workspace sidebar reuse the same button classes. Scope multiplayer changes to the workspace component and run both sidebar modes plus the production type check before bundling Dev. Vite alone can emit a working multiplayer bundle even when personal mode would crash.

For single-Mac deployments, build on the target Mac with a temporary toolchain if needed. Keep source and assets on the requested targets. Do not assume another Mac is authorized as a build host.

For the target Mac build, return to the absolute staging directory after Cargo finishes before copying the Dev bundle. Check the staged app identifier and signature, then compare its web assets with the files served through the target Mac’s forward before replacing the running app.

Keep the rehearsal setup script separate from any scripts it generates. Run the setup from a different filename or standard input so writing the migration check cannot overwrite the running script. Validate generated scripts with `bash -n` before running them.

For project delivery, close the desktop renderer before releasing the simulated provider. Drop an acknowledgement after the service commits, restart the disposable daemon while zmx stays up, and check both the teammate’s history and the provider invocation count.

When testing two developers, let each owner reach their private session before checking the shared rows. A channel card can arrive before zmx reports the new process. Scope controls and status checks to the visible thread because the app keeps other threads mounted.

On the pilot host, check that the disposable Linux user can traverse the fixture bin directory under the rehearsal umask. Put the simulated transcript index in that daemon’s configured Codex home. Verify both project histories before adding shared questions to either thread.

For private desktop comparisons, wait for the connected channel controls and the usage total before capturing either window. A mounted composer alone can still show the connecting state. In live shell rehearsals, save the session name returned by POST /sessions before making assertions. A custom name is a suffix. Confirm the disposable folder and session identity before cleanup.

For integration checks, use a disposable home with no configured integrations. Preserve the browser cache path before changing home. Match the message composer by its textbox role and check its rendered text so the test covers inline session pills.

For regular Blimp routing tests, use separate personal daemons and the production renderer. Right-click an inactive destination workspace while it has a routed thread selected. Workspace settings must describe that workspace, while the open thread must show its original channel and its actual session server.

Check the renderer’s required project protocol against the rehearsal daemon before testing shared launches. The regular 0.4.13 server lacks the protocol 2 checks used by the Phase 20d project service. Use the matching disposable service for those tests and keep the renderer’s access checks enabled. Isolate the server test data with a disposable BLIMPD_SOCKET. Putting HOME under /tmp hides recent folders and long home paths can truncate terminal assertions.

When testing draft destinations, close the sender immediately after posting a human message, reopen once with a mismatched grant, then reconnect with the correct grant. Verify a fresh model mention launches exactly once. A restored human post must never pin a later project. Test an unfinished model prompt and an attachment separately so a changed default cannot redirect either.

The channel model chip identifies the actual model picker in regular and linked rehearsals. Give adjacent actions their own selectors. Wait for the destination gate to appear before counting writes caused by advice, so the preceding channel creation has completed. In the native bridge fixture, supply attachments through pick_upload.

When deriving a short reason from evaluation notes, test a sentence that praises a different model. Keep the reason with its named model when account checks remove the first choice.

For hosted checks, keep one-use code files separate from Chromium profile directories. Use the canonical Host header even when checking a restored listener over loopback. Count deliberate denial probes separately from automatic browser traffic. At phone widths, scope thread checks to the visible feed because the collapsed sidebar retains matching text.

When opening a new shared thread, race the create response against a live update from a second profile. Hold the newest thread list until the earlier refresh finishes, then verify that the composer opens. A sidebar row alone does not prove the new thread stayed selected.

For hosted device recovery, wait for the read-only replacement code. The editable field with the same label can still hold the old code while the request is pending. Keep browser checks safe to import in the headless renderer tests, where the native bridge can be mocked without a document.

On phones, check individual header buttons at 320 and 390 pixels. A visible wrapper can hide a wrapped toolbar and a missing composer hint can move Send to the wrong side.

Keep each native site's browser data separate. WebKitGTK exposes only the first context to WebDriver. Drive the extra site windows exclusively on an isolated Xvfb display and trust the test CA only inside the app's temporary mount namespace. Verify the switch through the native menu and confirm the restored draft reached the correct database.

Keep the private spec controls separate from the model suggestion selector. Exercise both in one visible session before checking a run, so a second control cannot be mistaken for advice.

For restart rehearsals, consume each HTTP response and check the persisted run before shutdown, after reconnect and after duplicate confirmation. Use a short disposable home outside both the source tree and /tmp for recent-folder and workspace tests.

In a disposable daemon entry point, dispatch on the command before calling serve. Blimp invokes the same entry point for usage-scan. A second server can replace the socket after 30 seconds and make a restart test read the wrong process. Verify the socket stops answering between shutdown and restart.

For private workflow rehearsals, use a disposable home and fake native clients. Check both sides of the boundary. A linked execution credential must get 403 on every private workflow endpoint, including read and Stop. A changed login must invalidate the original confirmation before another turn can start.

In patch viewers, keep newline characters outside full-width inline-block spans. Verify that adjacent added and removed lines have increasing screen positions as well as checking the copied text byte for byte. DOM text can be correct while all the additions appear on one row.

For private runs, force history writes to fail during both Start and Stop. Start must fail before dispatch and Stop must still cancel the provider. Check new paths against the confirmed commit even when a tracked ancestor has been removed locally. Reopen both the first patch and its fix and compare each with the Git diff in its own directory.

When a parallel suite is interrupted, identify leftover terminals by the disposable socket folder, fixture name and creation time. Check that each has no attached clients before closing it. Match both test socket paths on the disposable daemon before stopping it. Never clean up by a global name match. Preserve the operating system username when changing the home for installer tests.
