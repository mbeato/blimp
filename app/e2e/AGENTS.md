## Chat file links

When testing a file mentioned in chat, check how the original message represented it.
Cover both an explicit Markdown link and a later filename in backticks in the same
conversation. Put the fixture in a nested folder so opening the basename from the
workspace root cannot pass by accident. Keep fenced examples inert.

## File transfers

Run Chromium and WebKit in separate Playwright invocations. A combined run shares
one server and upload folder, so the second browser can find the first browser’s
files and trigger duplicate-name handling. For Finder regressions, exercise the
native drag events as well as browser file drops.

## Desktop settings

Keep simulated desktop commands consistent with their Rust return types. In the Multiplayer settings test, load a saved site and verify that Urby stays disconnected until the user opts in.

## File creation

When testing focus while opening files, delay the first file read until the next name field has focus. Check focus again after the editor appears. A visible tab title can precede the editor load.
