<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/blimp-silver.svg">
    <img src="brand/blimp-ink.svg" width="104" alt="">
  </picture>
</p>
<h1 align="center">blimp</h1>
<p align="center"><strong>Run coding agents on your server. Pick up where you left off on your Mac.</strong></p>
<p align="center">
  <a href="https://github.com/mbeato/blimp/releases/latest">Download for Apple silicon</a> &nbsp;·&nbsp;
  <a href="docs/screenshots/tour.gif">21-second demo</a> &nbsp;·&nbsp;
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp;
  <a href="docs/GUIDE.md">User guide</a> &nbsp;·&nbsp;
  <a href="docs/SECURITY.md">Security</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/editor-dark.png">
  <img src="docs/screenshots/editor.png" width="100%" alt="Blimp showing a cart rounding fix in chat alongside the TypeScript file, with another session waiting for an answer.">
</picture>

Blimp connects to **Claude Code, Codex and Antigravity** over SSH using the tools and logins already on your server. Close your laptop while an agent works, then reopen Blimp to see what changed and what needs your input. No Blimp account required.

## Working in Blimp

- **See what needs you.** Activity brings together sessions from your connected servers. Jump straight to the agent waiting for an answer while the others keep working.
- **Keep work in context.** Open a repo as a workspace, group related tasks in channels and start a separate thread for each change. Press **⌘K** to find one by name.
- **Follow a change from chat to code.** Open a file beside the conversation, edit it and preview the running site. Switch to **Terminal** for the full interactive session, then back to **Chat**.

<details>
<summary><strong>Watch the 21-second demo</strong> · Activity, chat, files and terminal</summary>

![Opening Cart totals from Activity, inspecting the project files, switching to the terminal and finding the session with keyboard search](docs/screenshots/tour.gif)

Captured in the browser build with a fictional storefront and sample conversations.
[Captioned MP4](docs/screenshots/tour.mp4?raw=true) · [Activity](docs/screenshots/home-dark.png) · [Chat and editor](docs/screenshots/editor-dark.png) · [Terminal](docs/screenshots/main-dark.png) · [Search](docs/screenshots/palette-dark.png)

</details>

## Quick start

You'll need an **Apple silicon Mac** and a machine you can reach over SSH without a password prompt. The server can run Linux (x86-64 or ARM64) or macOS 13+ on Apple silicon. [Check the requirements](docs/GUIDE.md#requirements).

1. **On the server**, install and sign in to the coding tool you want to use. Run the [Blimp installer](install.sh) as your regular user.

   ```sh
   curl -fsSL https://raw.githubusercontent.com/mbeato/blimp/main/install.sh | sh
   ```

   The installer sets up `blimpd`, the server process, and `zmx`, which keeps sessions alive. It also installs Claude Code hooks and backs up existing settings. [See what changes](docs/GUIDE.md#install-the-server-part).

2. **On your Mac**, download the [latest disk image](https://github.com/mbeato/blimp/releases/latest), drag **blimp** to Applications and open it. Check the release notes for signing status and [first-launch instructions](docs/GUIDE.md#install-the-app).

3. **Add your server** using the host or alias you use with SSH. Press **⌘O** to open a repo. In **#general**, type `@`, pick an installed agent and give it a task. For example, ask it to trace a request through the codebase.

> **Before you disconnect**
>
> On Linux with systemd, enable [linger](docs/GUIDE.md#requirements) so logging out doesn't end your sessions. On a [Mac server](docs/GUIDE.md#a-mac-as-the-server), stay signed in to the desktop.

## What runs where

Your Mac uses your existing SSH configuration to reach a private socket on the server. The server runs your command-line tools as your user. You can still attach from a regular terminal with `zmx attach <name>`.

Treat a Blimp connection like shell access. It can read and change files in your home directory. Blimp is designed for one person using their own machines. [Read the security model](docs/SECURITY.md).

## Explore

| Topic | Links |
| --- | --- |
| **Using Blimp** | [First run](docs/GUIDE.md#first-run) · [Keyboard shortcuts](docs/GUIDE.md#keyboard-shortcuts) · [Models and keys](docs/GUIDE.md#models-and-keys) |
| **Setup help** | [Troubleshooting](docs/GUIDE.md#troubleshooting) · [Uninstall](docs/GUIDE.md#uninstall) |
| **Building from source** | [Development](docs/GUIDE.md#development) · [Architecture](docs/DESIGN.md) · [iPhone app](ios/README.md) |
| **Project** | [Releases](https://github.com/mbeato/blimp/releases) · [Report an issue](https://github.com/mbeato/blimp/issues) · [MIT license](LICENSE) |
