# Security

## Reporting a problem

Please email **hello@averystudio.org** with "Security" in the subject line. Do not open a public GitHub issue for a security problem.

Helpful to include:

- what an attacker can do, and what they need first (for example: a web page you visit, another Chrome extension, or a program already running on the Mac)
- the steps to reproduce it
- the Nicely extension version (at `chrome://extensions`) and the bridge version (`--status` or `curl http://127.0.0.1:47823/health`)

Please give us a chance to fix the problem before you publish details.

## What is in scope

- The local bridge (`bridge/`): the HTTP server on 127.0.0.1, pairing, the bridge proof, how it runs the Claude Code, Codex and Ollama backends, and the OpenRouter key handling.
- The Chrome extension (`extension/`): what it reads from Gmail, what it writes into the email, and what it sends to the bridge.
- The macOS installer and uninstaller (`installer/`, `scripts/build-installer.mjs`).

The README section "Privacy and security" describes what the code is meant to guarantee, including known limits (first-time pairing is trust on first use; the installer is not signed by Apple yet).

## Out of scope

- Problems in Ollama, Claude Code, the Codex CLI or OpenRouter themselves. Please report those to their makers.
- Attacks that need full control of your Mac user account already.
