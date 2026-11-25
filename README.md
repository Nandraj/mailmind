# MailMind

A local-first desktop email client. AI models running on **your** machine (llama.cpp, Ollama, LM Studio…) read, summarize, organize and clean up your mail. Cloud models are optional and off by default.

Built with Tauri 2 (Rust) + React/TypeScript. Mail stays on your computer: IMAP/SMTP go straight to your provider, messages are cached in a local SQLite file, passwords live in the OS keychain.

## Install

| OS | File | Notes |
|---|---|---|
| macOS 11+ | `MailMind_*_aarch64.dmg` (Apple Silicon; built locally) | Drag to Applications. Builds are **unsigned**: on first launch right-click → Open, or run `xattr -cr /Applications/MailMind.app`. |
| Windows 10 / 11 | `MailMind_*_x64-setup.exe` (or `.msi`) | Installs per-user. SmartScreen may warn because the build is unsigned: *More info → Run anyway*. Needs the WebView2 runtime (already on current Windows 10/11; the installer fetches it if missing). |
| Linux (Ubuntu 22.04+) | not published yet | Planned if there is demand. You can build it yourself (see below). |

## Before first use

1. Run your models, for example with llama.cpp:
   - chat: `llama-server -m <chat-model>.gguf --port 8080`
   - embeddings: `llama-server -m bge-m3.gguf --embeddings --pooling cls --port 8081 -c 8192 -b 8192 -ub 8192 -np 1`
2. **AI models** tab: add the chat and embedding endpoints, press Test.
3. **Accounts** tab: add an account using an **app password** (Gmail, iCloud, Yahoo…). Outlook.com / Microsoft 365 need OAuth, which is not built yet.

Local-only mode is on by default and blocks any non-local model endpoint.

## Where data lives

- macOS: `~/Library/Application Support/com.mailmind.app/mailmind.db`
- Windows: `%APPDATA%\com.mailmind.app\mailmind.db`
- Linux: `~/.local/share/com.mailmind.app/mailmind.db`

Passwords and API keys are in the OS keychain, never in that file.

## Develop

```
npm install
npm run tauri dev
```

Tests: `cd src-tauri && cargo test`.

## Build installers

Each OS must be built on that OS (Tauri does not cross-compile desktop bundles).

- **Locally:** `npm run tauri build` → bundles in `src-tauri/target/release/bundle/`.
- **Windows:** push this folder to GitHub and run the **release-windows** workflow (Actions tab → *Run workflow*), or push a tag such as `v0.1.0`. It builds the installer and attaches it to a draft release.

Building on Linux yourself (Ubuntu 22.04+) needs: `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev patchelf`.

## License

MIT. See [LICENSE](LICENSE). You can use, modify and redistribute MailMind freely, including commercially.
