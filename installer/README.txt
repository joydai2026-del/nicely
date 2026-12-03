Nicely Bridge

This folder holds the small helper program that lets the Nicely Chrome
extension use the models on this Mac (Ollama, Claude Code, Codex) or
OpenRouter. It starts by itself when you log in and listens only on this Mac
(127.0.0.1, port 47823).

  bridge/     the helper program
  runtime/    a private copy of Node.js that runs it (from nodejs.org)

Your settings and pairing are kept in ~/.config/jotmail, not here.

To update: download the new installer and open it. Settings are kept.
To remove: double-click "Uninstall Nicely Bridge.command" in this folder.
It turns off auto-start, stops the helper and moves this folder to the Trash.
