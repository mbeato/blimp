# iPhone Model & Effort Pickers, Codex Chat, and Shared Integrations

Date: 2026-12-12. Status: design.

Scope: `ios/` (`BlimpKit` and `Blimp` iPhone app). Server (`blimpd`) already implements all required routes as of `v0.3.36` (`GET /models`, `POST /sessions/:name/switch`, `DELETE /sessions/:name/switch`, `GET/PUT/PATCH/DELETE /integrations`, `POST /integrations/:id/test`, Codex chat, and immediate `Session.model` / `Session.effort` / `Session.switch`).

## Goal

Bring the iPhone app to full parity with the Mac app for:
1. **In-chat model & effort pickers** (supporting Claude, GLM, Antigravity, and Codex/OpenAI with per-model `Ultra` effort, cross-model effort carry-over, and handoff/switching banners).
2. **Codex chat support on iPhone** (`Session.isCodex`, `isChatCapable`, `"Codex"` agent wording, and waiting-on-Mac card for Codex approvals).
3. **Settings → Integrations on iPhone** (list, enable/disable toggle, live connection **Test**, add/edit Remote HTTP and Local Command MCP integrations with write-only secrets, and swipe-to-delete).

## Architecture & module plan

### 1. `BlimpKit` (pure Swift 6 models & logic, unit-tested on Linux & macOS)
- **`ios/BlimpKit/Sources/BlimpKit/Models.swift`:**
  - Add `SwitchView` (`state`, `targetKind`, `targetModel`, `targetEffort`, `targetLabel`, `mode`, `error`), `SwitchModelOption` (`kind`, `model`, `label`, `pill`, `efforts`), `SwitchModelGroup` (`harness`, `label`, `options`), `SwitchModelsResponse` (`groups`, `efforts`).
  - Add `Session.switchView` (coding key `"switch"`), `Session.effort`, `Session.worker`, plus `Session.isCodex` (`kind != "codex-login" && (harness == "codex" || kind == "codex")`), updating `isChatCapable` (`chat == true || isClaude || isAntigravity || isCodex`), `agentName` (`"Antigravity"` / `"Codex"` / `"Claude"`), and `canSwitchModel` (`isChatCapable && worker != true`).
  - Add `ChatMessage.file` and `ChatMessage.inPlace` for switch notices.
  - Add `IntegrationView`, `IntegrationInput`, `IntegrationTestResult`.
- **`ios/BlimpKit/Sources/BlimpKit/SwitchHelpers.swift` *(new)*:**
  - Pure Swift helpers mirroring the Mac app: `SwitchHelper.harness(for:)`, `SwitchHelper.harnessFamily(_:)`, `SwitchHelper.viaHandoff(currentHarness:targetHarness:hasMessages:)`, `SwitchHelper.orderGroups(_:currentHarness:)`, `SwitchHelper.isOptionActive(session:label:option:)`, `SwitchHelper.effortOptions(response:session:label:)`, `SwitchHelper.effortMenuLabel(_:)`, `SwitchHelper.parseArgs(_:)`, `SwitchHelper.formatArgs(_:)`, `SwitchHelper.formatTestSummary(_:)`, `SwitchHelper.buildIntegrationInput(...)`.
- **`ios/BlimpKit/Sources/BlimpKit/ChatTurns.swift`:**
  - Add `"ultra": "Ultra effort"` to `ChatFormat.effortLabel(_:)`.

### 2. Networking & Store (`ios/Blimp/Net/API.swift`, `ios/Blimp/Model/Store.swift`)
- **`API.swift`:**
  - Add optional `timeout: TimeInterval = 10` parameter to `call(...)` so `testIntegration` uses `20` seconds (exceeding the server's 15s test cap).
  - Add `APIError.notFound` (on HTTP `404`) so older servers without `/models` or `/integrations` degrade cleanly.
  - Add `models()`, `switchSession(name:kind:model:effort:currentEffort:skipHandoff:)`, `cancelSwitch(name:)`, `integrations()`, `saveIntegration(id:input:)`, `toggleIntegration(id:enabled:)`, `removeIntegration(id:)`, `testIntegration(id:)`.
- **`Store.swift`:**
  - Expose thin async helpers delegating to `API` (`models()`, `switchSession(...)`, `cancelSwitch(...)`, `integrations()`, `saveIntegration(...)`, `toggleIntegration(...)`, `removeIntegration(...)`, `testIntegration(...)`).

### 3. iPhone Chat UI (`ios/Blimp/Views/`)
- **`ModelPickerSheet.swift` *(new)*:**
  - Native SwiftUI `.sheet` (`presentationDetents([.medium, .large])`) opened from the model button in `ComposerMetaLine`.
  - Fetches `GET /models`, orders current harness first, displays cross-family groups with a subtle `"via handoff"` badge in the section header when the chat has messages, shows a checkmark on the active model, and calls `switchSession` carrying `currentEffort`.
- **`ChatCards.swift` & `SessionView.swift`:**
  - Upgrade `ComposerMetaLine` into an interactive bar for `session.canSwitchModel`:
    - Tappable model pill (`Claude · Opus ▾` or `Switching…`) opening `ModelPickerSheet`.
    - Tappable effort `Menu` (`High effort ▾` or `Effort ▾`) hidden on GLM, showing per-model effort levels (including `Ultra` on supporting Codex models).
    - Keeps cost text right beside them.
    - Both controls disable while working, waiting on a prompt, or switching.
  - Add `SwitchStatusBar` above `InputBar` when `session.switchView` is non-nil:
    - `"writing"`: spinner + `"Writing handoff for …"` + **Cancel** button.
    - `"swapping"`: spinner + `"Switching to …"`.
    - `"failed"`: error text + **Switch without handoff** (or **Retry** when `mode != "handoff"`) + **Cancel**.
  - Disable `InputBar` while `switchView.state` is `"writing"` or `"swapping"`.
  - Update `NoticeRow` in `MessageViews.swift`: when `kind == "switch"` and `inPlace == true`, render a slim centered caption line (`"Effort set to High"`); otherwise keep the full horizontal divider.
  - Update `SessionView` waiting-unknown logic to include Codex (`session.isCodex && state == .waiting`).

### 4. iPhone Settings → Integrations (`ios/Blimp/Views/SettingsView.swift`, `IntegrationsView.swift`)
- **`SettingsView.swift`:** Add an **Integrations** section with `NavigationLink("Integrations") { IntegrationsView() }`.
- **`IntegrationsView.swift` *(new)*:**
  - Native SwiftUI `List` with top explanation footer, `+` toolbar button, per-row enable/disable `Toggle`, kind badge (`Remote` / `Local`), URL/command summary, write-only secret chips (`Bearer token: Set`, header/env names), **Test** button with live result (`Connected — N tools` or red error), tap-to-edit, swipe-to-delete, and graceful `"Update the server to manage shared integrations"` state on `404`.
  - `IntegrationEditorSheet`: segmented Remote / Local picker, name field (locked on edit), URL + secure Bearer token (preserve blank / clear toggle) + custom headers, or Command + Arguments + private env vars.

## Testing & Verification
- Unit tests in `ios/BlimpKit/Tests/BlimpKitTests/SwitchAndIntegrationsTests.swift` covering all JSON decoding/encoding, `Session` Codex/switch/effort properties, `SwitchHelper` 3-family `viaHandoff`, active model matching, per-model `Ultra` effort options, `parseArgs`/`formatArgs`, and `buildIntegrationInput` secret preservation.
- Push feature branch `ios-switchers-integrations` and verify the full GitHub Actions `iOS` workflow (Linux `swift test`, macOS `swift test`, Xcode simulator build, and iOS simulator E2E suite) passes 100% before merging to `main` and releasing `v0.3.38`.
