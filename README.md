# Nicely for Gmail

Type rough notes in a Gmail compose window. Nicely writes a finished draft into the email.

![Nicely demo](docs/store/assets/nicely-demo.gif)

- **What it does:** a Chrome extension for Gmail plus a small helper on your Mac. You jot notes, pick a model, and Nicely writes the draft in your compose window. You read it and press Send yourself.
- **What it costs:** Nicely is free and open source (MIT). The model is yours: a local Ollama model is free, Claude and Codex use the paid plan you already have, OpenRouter is pay per use.
- **Privacy:** no Nicely server and no Nicely account. With a local model your text stays on your Mac. Nicely never presses Send.

## Install

You need a Mac (macOS 11 or later), Google Chrome, and Gmail on the web. Two parts: the extension (in Chrome) and the bridge (a small helper program on your Mac). About 10 minutes.

### 1. Add the extension to Chrome

Nicely is waiting for approval on the Chrome Web Store. Until then you load it by hand:

1. Open the [latest release](https://github.com/joydai2026-del/nicely/releases/latest) and download `nicely-extension-<version>.zip`. Double-click the zip to unzip it.
2. Move the unzipped folder somewhere it can stay, for example your Documents folder. Chrome loads Nicely from this folder every time, so do not delete or move it later.
3. In Chrome, go to `chrome://extensions`. Turn on **Developer mode** (top right). Click **Load unpacked** and pick the unzipped folder.
4. Click the puzzle-piece button at the top right of Chrome, then the pin next to Nicely, so the Nicely icon stays in view.

### 2. Install the bridge

A Chrome extension cannot run programs on your Mac. The bridge is the small helper that does that part: it takes your notes from the extension, runs the model, and hands back the draft.

1. From the same [release page](https://github.com/joydai2026-del/nicely/releases/latest), download `Nicely-Bridge-<version>.pkg` (and, if you want to check it, the `.sha256` file next to it).
2. Double-click the `.pkg`. macOS blocks it the first time and says it cannot verify it. Click **Done** (or **OK**).
3. Open **System Settings > Privacy & Security**, scroll down to the message about Nicely-Bridge, and click **Open Anyway**. macOS may ask for your Mac login password to confirm.
4. The installer opens. Click through it. It installs for you only and needs no admin password.

**Why the warning:** the installer is not signed by Apple yet, because that needs a paid Apple Developer ID and Nicely does not have one yet. To check that your file is the one published here, open Terminal (Applications > Utilities > Terminal) and run the line below; it should print `OK`.

```
cd ~/Downloads && shasum -a 256 -c Nicely-Bridge-*.pkg.sha256
```

What the installer does:

- Puts the bridge and its own copy of Node.js in `~/Library/Application Support/Nicely`. You install nothing else.
- Starts the bridge now and every time you log in. macOS may show a note that a background item was added. That is the bridge.
- Keeps your settings in `~/.config/jotmail`. (Nicely's early working name was jotmail. A few internal names still use it: this folder, the background item `com.jotmail.bridge`, and the Keychain item `jotmail-openrouter`. They are all Nicely.)

### 3. Pair Chrome with the bridge

Click the Nicely icon. The settings page opens on **Get started**, a 4-step list:

1. **Bridge running** should show a check mark. If not, click **Check again**.
2. **Pair this browser:** click **Pair**. This links this Chrome to the bridge so no other program can use it.
   - Pair within 10 minutes of installing the bridge. After that, pairing needs a code: Nicely shows a line to paste in Terminal, Terminal prints a 6-digit code, and you type it next to **Pair**.
3. **Connect a model** (next section).
4. **Set your sign-off** (optional): the closing line added to every draft, for example "Best," and your name.

### 4. Connect a model

You need one model. The **Models** page shows each one with its state and the button that fixes it.

| Model | What you need | Where your text goes |
|---|---|---|
| **Local** (Ollama) | The free [Ollama app](https://ollama.com/download) and one model. If you have none, the page suggests a small one (`llama3.2`, about 2 GB) and gives the line `ollama pull llama3.2` to copy. Then pick it from the list. | Stays on your Mac |
| **Claude** | [Claude Code](https://code.claude.com/docs/en/setup) installed, with a Claude plan (Pro or Max). Click **Sign in to Claude**: a Terminal window opens with the sign-in; approve the page in your browser. | Anthropic |
| **Codex** | The [Codex CLI](https://developers.openai.com/codex/cli) installed, with your ChatGPT plan. Click **Sign in to Codex**, same as above. | OpenAI |
| **OpenRouter** (under "More") | An OpenRouter API key, pay per use. See [OpenRouter key](#openrouter-key). | OpenRouter and the provider you pick |

When a row says **Ready** or **Connected**, click **Use this one**. You can switch models later in the Gmail panel.

No model at all yet? Local is the free and private choice: install Ollama, open it, download one model, and click **Check again**.

### 5. Write

Open `https://mail.google.com` (reload any Gmail tab that was already open). Start a new email or a reply and click the **Nicely** button in the bottom toolbar of the compose window.

- Type rough notes, in any language, or click a quick action: Polish, Shorter, Warmer, More formal, Translate (English and Chinese).
- Press **Generate**. Read the draft, edit it in the preview if you like.
- **Insert** (empty email), **Replace my text** or **Add below** (you already typed something). Your Gmail signature and the quoted thread are left as they were. **Undo** puts the email back.
- A yellow **Check** line means the draft promises something your notes did not, such as "by Friday". Nothing is removed for you.
- Press Send yourself.

## OpenRouter key

Nicely never asks for the key on a web page. You put it in the macOS Keychain yourself, and the bridge reads it from there each time.

1. Copy your OpenRouter API key.
2. In Terminal, run this line exactly. It ends with `-w` and nothing after it, so the key is not typed on the command line:

   ```
   security add-generic-password -U -s jotmail-openrouter -a jotmail -w
   ```

3. When it asks for the password, paste your key and press Return. Nothing shows while you paste. It asks a second time: paste and press Return again.
4. In Nicely settings > Models, click **Check again**, then pick an OpenRouter model.

To remove the key: `security delete-generic-password -s jotmail-openrouter`

Nicely asks OpenRouter to use only providers that do not collect your data (`provider.data_collection: "deny"`).

## How it works

```
Gmail compose window          Chrome extension           Bridge on your Mac           Model you picked
(your notes, the thread)  ->  service worker         ->  127.0.0.1:47823          ->  Ollama (on your Mac)
                              (talks only to              (pairing token,              Claude Code or Codex CLI
draft written into email  <-   127.0.0.1)            <-   no shell, no tools)     <-   OpenRouter (HTTPS)
```

1. You press Generate. The extension reads the compose window (and, for a reply, the open thread).
2. It checks that the program on the port really is your paired bridge, then sends the text.
3. The bridge builds the prompt and runs the model you picked, with tools turned off.
4. The draft comes back and the extension writes it into the email as plain text.

## Privacy and security

What Nicely reads: the compose window you use it in (subject, recipients, the text you typed, not your signature) and, for a reply, the messages of the thread open on screen (at most 20 messages and about 6000 characters). Nothing else in your mailbox.

Where it goes: only to the model you pick (see the table above). An Ollama model whose name ends in `:cloud` or `-cloud` runs on Ollama's servers, so Nicely treats it as a cloud model.

What is kept on your Mac:

- Settings and the pairing token in Chrome's extension storage. A hash of the token in `~/.config/jotmail/config.json` (folder readable only by you).
- **Learning from sent emails, on by default.** When you send an email from Gmail, the text you typed (not the signature, the quoted thread or the recipients) is saved in `~/.config/jotmail/style-examples.json`, the latest 30 per Gmail account. These examples go only to the local model unless you turn on "Also use my examples with cloud models". Turn learning off, view or delete examples in settings > Privacy and learning.
- A log, `~/.config/jotmail/bridge.log`, with times, model names, sizes and error codes. Never your notes, emails or drafts.
- Your OpenRouter key, if you add one, in the macOS Keychain only.

How the bridge is protected:

- It listens on `127.0.0.1` only, and refuses requests whose `Host` is not `127.0.0.1` or `localhost` on its port (this blocks DNS rebinding).
- Web pages cannot call it: it only accepts `chrome-extension://` origins, never answers CORS preflights, and every POST must be JSON with an `X-Jotmail: 1` header. A program on your Mac can fake those headers, so the real lock is pairing: every request that carries email text needs the pairing token.
- Pairing:
  - The very first pairing is open for 10 minutes after the bridge starts, one click, no code. This is trust on first use: in that window, another program on your Mac, or another Chrome extension allowed to reach 127.0.0.1, could pair first. Pair right after you install.
  - After that, a new Chrome profile can pair only with a 6-digit code printed in Terminal by `--pair-window`. One code, one pairing, five wrong tries close it. At most 8 profiles.
  - The bridge stores only a hash of each token.
- Before the extension sends its token or any email text, it sends a random number and the bridge must answer with an HMAC keyed from the pairing. Something else on the port cannot answer, and then nothing is sent and you see "Something else is using Nicely's port". Limits: this check cannot protect the pairing step itself, and it runs as a separate request just before each call.
- Models run without tools. Claude runs as `claude -p --tools "" --strict-mcp-config --safe-mode --setting-sources "" --disable-slash-commands --no-session-persistence --permission-prompts none` from an empty folder. Codex runs as `codex exec --ephemeral --ignore-user-config --ignore-rules -s read-only` with no MCP servers, web search off and every tool feature turned off; if Codex reports a tool call anyway, the bridge throws the result away. Ollama uses its plain chat API.
- Text goes to the CLIs on stdin, never on the command line, and never through a shell.
- Limits per request: 256 KB in, 120 seconds per draft, one draft at a time per model.
- Email text is treated as data, not instructions: it goes into the prompt inside marked blocks.
- The Gmail content script makes no network calls. Only the extension's service worker talks to the bridge, and only on `127.0.0.1`.
- Nicely never clicks Send and never sends mail.

To report a security problem, see [SECURITY.md](SECURITY.md).

## Limits

- Mac only. Chrome only (version 116 or later). Gmail on the web only (`mail.google.com`).
- The bridge installer is not signed by Apple yet, so macOS asks you to allow it once (see Install).
- Until the Chrome Web Store listing is approved, the extension is loaded with "Load unpacked" and does not update by itself. To update, download the new release and load it again.
- Some internal names still say jotmail: the settings folder `~/.config/jotmail`, the background item `com.jotmail.bridge`, the Keychain item `jotmail-openrouter`, and `JOTMAIL_*` settings for developers.
- The OpenRouter backend has been tested only against stand-ins, not the live OpenRouter API.
- Draft quality and speed depend on the model. A large local model can take several seconds, and longer the first time while it loads.

## Troubleshooting

The commands below are for the installed bridge. Nicely settings > Advanced shows the same commands with **Copy** buttons.

| You see | Do this |
|---|---|
| "The Nicely bridge is not running." | Open the installer again, or click **Copy** next to the command shown, paste it in Terminal, press Return, then click **Check again**. |
| "Pairing is closed" | Copy the line Nicely shows, paste it in Terminal, then type the 6-digit code it prints next to **Pair** within 10 minutes. |
| "Paired with a different copy of the Nicely extension" | This happens if you moved the extension folder or loaded it from a new one. Copy the reset line Nicely shows, run it in Terminal, do what it prints, then pair again. |
| "Something else is using Nicely's port" | Another program answers on port 47823 and could not prove it is the bridge, so nothing was sent. Quit that program. |
| "Claude is not signed in" or "Codex is not signed in" | Click **Sign in to Claude** (or Codex) in the panel or settings. By hand: `claude auth login` or `codex login` in Terminal. |
| Sign in opened nothing | Look for a Terminal window behind Chrome. If macOS asks whether Terminal may open the file, allow it. |
| Local: "Ollama is not running" | Open the Ollama app. |
| No Nicely button in Gmail | Reload the Gmail tab and check that Nicely is on at `chrome://extensions`. If the toolbar is not found, a small Nicely button shows at the corner of the message body. |
| "Nicely was updated or reloaded." | Reload the Gmail tab. |

Check the bridge from Terminal:

```
"$HOME/Library/Application Support/Nicely/runtime/node" "$HOME/Library/Application Support/Nicely/bridge/server.js" --status
curl http://127.0.0.1:47823/health
```

## Uninstall

1. **Bridge:** in Finder, choose Go > Go to Folder, paste `~/Library/Application Support/Nicely`, and double-click **Uninstall Nicely Bridge.command**. Press Return in the Terminal window. It turns off auto-start, stops the bridge and moves the folder to the Trash.
2. **Extension:** at `chrome://extensions`, click **Remove** on Nicely. This deletes its settings in Chrome.
3. **Your data (optional):** the uninstaller keeps your settings so a reinstall is easy. To remove them too, move the folder `~/.config/jotmail` to the Trash (it holds the pairing, the saved sent-email examples and the log). If you added an OpenRouter key: `security delete-generic-password -s jotmail-openrouter`

## For developers

Plain JavaScript, no build step, no npm packages at run time.

- `extension/`: the Chrome extension (Manifest V3).
- `bridge/`: the local server (Node 22 or later, built-in modules only).
- `installer/` and `scripts/build-installer.mjs`: the macOS package.
- `test/`: unit tests. `e2e/`: browser tests.

### Run from source

Load `extension/` with **Load unpacked**, then from the repo folder:

```
node bridge/server.js --install        # start now and at every login (writes ~/Library/LaunchAgents/com.jotmail.bridge.plist)
node bridge/server.js --status         # is auto-start on, does the bridge answer
node bridge/server.js --pair-window    # open pairing for one more Chrome profile (prints a code)
node bridge/server.js --restart        # restart the bridge
node bridge/server.js --uninstall      # turn auto-start off and stop the bridge
node bridge/server.js --reset-pairing  # forget every paired profile
node bridge/server.js --help           # all commands
npm start                              # run in this Terminal window until Ctrl+C
```

`--port 47900` (or `JOTMAIL_PORT`) uses another port; set the same port in settings > Advanced. The source install and the packaged install use the same background item, so the one installed last wins. Keep one bridge per Mac.

An unpacked extension reloads itself when files in `extension/` change: the bridge reports a fingerprint of that folder in `/health`.

CLI paths can be pinned in `~/.config/jotmail/config.json` as `"paths": { "claude": "...", "codex": "..." }`. Otherwise the bridge looks in `PATH`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and `~/.npm-global/bin`.

### Tests

```
npm test               # unit tests (node --test, no packages needed)
npm run e2e            # browser tests: real Chromium + extension + bridge on a Gmail-like page
npm run e2e:real       # the same, plus one real run with the local model
npm run real           # one real draft each from Ollama, Claude and Codex through the bridge
```

The auto-start tests use a temporary home folder and a fake `launchctl`, so they never touch launchd. The browser tests need `playwright-core` and a Chromium build: set `JOTMAIL_PLAYWRIGHT` (a `playwright-core` folder) and `JOTMAIL_CHROMIUM` (a Chromium binary) if they are not found by themselves.

Test settings: `JOTMAIL_PORT`, `JOTMAIL_CONFIG_DIR`, `JOTMAIL_TIMEOUT_MS`, `JOTMAIL_OLLAMA_URL`. `JOTMAIL_FAKE_BACKEND=1` turns on a fake model (tests only).

### Build

```
npm run build:installer                # writes dist/Nicely-Bridge-<version>.pkg and a .sha256 file
sh scripts/build-store-zip.sh          # writes dist/nicely-extension-<version>.zip for the Chrome Web Store
```

`build:installer` needs the macOS developer tools (`pkgbuild`, `productbuild`) and a network connection. It downloads the newest Node 22 LTS from nodejs.org, checks its SHA-256 against nodejs.org's list and its Apple code signature (Node.js Foundation), and builds an unsigned package. Options: `--arch arm64` or `--arch x64` (one chip only, smaller), `--node v22.x.y`.

### Contributing

Issues and pull requests are welcome. Please run `npm test` before you open a pull request, and keep the rules the code already follows: no npm packages at run time, no shell for model commands, no HTML strings in the content script, and no email text in logs.

## License

MIT. See [LICENSE](LICENSE).

## Contact

Nicely is made by Avery Studio. Questions: hello@averystudio.org. Privacy policy: [docs/store/privacy-policy.md](docs/store/privacy-policy.md).
