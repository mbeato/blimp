# iPhone Model & Effort Pickers, Codex Chat, and Shared Integrations Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add in-chat model & effort pickers, Codex chat support, switching banners, and Settings → Integrations to the iPhone app (`ios/`).

**Architecture:** Pure Swift 6 models & helpers live in `BlimpKit` (tested on Linux & macOS CI); HTTP calls live in `API.swift` / `Store.swift`; native SwiftUI sheets/menus/forms live in `ios/Blimp/Views/`.

**Tech Stack:** Swift 6.0, SwiftUI (iOS 26.0), SwiftPM (`BlimpKit`), XcodeGen (`ios/project.yml`).

**Spec:** `docs/superpowers/specs/2026-12-12-ios-switchers-and-integrations-design.md`

**Worktree:** `/tmp/blimp-ios-switch` (branch `ios-switchers-integrations`).

---

### Task 1 (Wave 1): `BlimpKit` models, pure helpers, and unit tests
- Modify `ios/BlimpKit/Sources/BlimpKit/Models.swift`
- Modify `ios/BlimpKit/Sources/BlimpKit/ChatTurns.swift`
- Create `ios/BlimpKit/Sources/BlimpKit/SwitchHelpers.swift`
- Create `ios/BlimpKit/Tests/BlimpKitTests/SwitchAndIntegrationsTests.swift`

### Task 2 (Wave 2): iPhone `API.swift`, `Store.swift`, Chat pickers + Codex + switch banners, and Settings → Integrations
- Modify `ios/Blimp/Net/API.swift`
- Modify `ios/Blimp/Model/Store.swift`
- Create `ios/Blimp/Views/ModelPickerSheet.swift`
- Modify `ios/Blimp/Views/ChatCards.swift`
- Modify `ios/Blimp/Views/MessageViews.swift`
- Modify `ios/Blimp/Views/SessionView.swift`
- Modify `ios/Blimp/Views/SettingsView.swift`
- Create `ios/Blimp/Views/IntegrationsView.swift`

### Task 3: Push branch, watch full GitHub Actions iOS CI, fix any Swift 6 / Xcode / E2E issues, merge to `main`, release `v0.3.38`
