# Nicely for Gmail Privacy Policy

Last updated: December 2, 2026

Nicely for Gmail ("Nicely") is a Chrome extension with a small helper program (the "bridge") that runs on your own Mac. You type rough notes, and Nicely writes an email draft into your compose window. You always press Send yourself.

This page says what Nicely reads, where that text goes, and what is kept.

## The short version

- Nicely has no server. The people who make Nicely never receive your emails, notes, drafts, contacts or settings.
- There are no accounts, no ads, no analytics and no tracking.
- Your text goes only to the writing model you pick. If you pick the Local model, it never leaves your Mac.
- Nicely never sends an email. It only writes into the draft on your screen.

## What Nicely reads

Nicely reads only the Gmail compose window you use it in, and only when you press Generate or one of the quick buttons (Polish, Shorter, Warmer, More formal, Translate). At that moment it reads:

- the notes you typed in the Nicely box
- the text you typed in the email (not your signature)
- the subject line
- the names and addresses in the To field
- for a reply, the messages of the thread that is open on screen (up to 20)

Nicely also reads the name on your Gmail account button once, to suggest a name for your sign-off, and the account address shown in the page title, to keep the writing examples of different accounts apart (see "What is kept").

Nicely does not read your inbox, other emails, contacts list, attachments, or any page other than mail.google.com.

## Where that text goes

The extension passes the text to the bridge on your Mac (address 127.0.0.1, which is your own computer). The bridge passes it to the one model you picked:

| Model you pick | Where the text goes | Whose terms apply |
|---|---|---|
| Local (Ollama) | Nowhere. It stays on your Mac. | None |
| Claude | To Anthropic, through the Claude Code app you already signed in to | Your agreement with Anthropic |
| Codex | To OpenAI, through the Codex app you already signed in to | Your agreement with OpenAI |
| OpenRouter | To OpenRouter and the model provider you chose, using your own key | Your agreement with OpenRouter |

The panel shows a line under the Generate button that says which of these applies before you press it.

For OpenRouter, Nicely asks OpenRouter to use only providers that do not collect prompts for training.

Nicely sends nothing to anyone else. The makers of Nicely do not run any service that your text passes through.

## What is kept, and where

Everything Nicely keeps is on your own computer.

| What | Where | Why |
|---|---|---|
| Your settings (model, tone, length, language, sign-off) | Chrome's local extension storage | So you do not set them each time |
| A pairing code between the extension and the bridge | Chrome's local extension storage, and a hashed copy in a private folder on your Mac | So only your copy of Nicely can use the bridge |
| Writing examples (optional, on by default): the text you typed in emails you sent from Gmail, up to 30 per account, without signatures, quoted threads or recipients | A private file in your home folder on your Mac | So drafts sound like you |
| A log of events with times and sizes only (never email text) | A private file in your home folder on your Mac | To find problems |
| Your OpenRouter key, if you add one | The macOS Keychain | So the bridge can use OpenRouter for you |

About writing examples:

- You can turn this off in Settings, under Privacy and learning. You can view or delete all stored examples there at any time.
- By default they are used only with the Local model. They are sent to Claude, Codex or OpenRouter only if you turn on "Also use my examples with cloud models". Then up to 4 are sent along with a request.
- The account an example came from is stored as a short scrambled tag, not as the address.

Nicely does not keep copies of the drafts it writes, apart from a short-lived list in your browser's memory that is used to avoid learning from its own unedited output. That list is cleared when the browser closes.

## What Nicely never does

- It never sends an email or clicks Send.
- It never sells or shares your data.
- It never uses your data for advertising, credit decisions or anything unrelated to writing your draft.
- It never loads code from the internet. All of the extension's code ships inside the extension.

## Permissions, and why

- **Read and change data on mail.google.com:** to add the Nicely button to the compose window, read the text listed above when you ask, and write the draft into the email.
- **Talk to 127.0.0.1:** to reach the bridge on your own Mac.
- **Storage:** to keep your settings.

## Removing Nicely and your data

- Remove the extension in Chrome (chrome://extensions) to delete its settings.
- Run the "Uninstall Nicely Bridge" item in the install folder to stop the bridge. It keeps your settings folder so a reinstall is easy.
- To delete everything else, delete the folder named `jotmail` inside the `.config` folder in your home folder, and the Keychain item named `jotmail-openrouter` if you added a key.

## Children

Nicely is not directed at children under 13.

## Changes

If this policy changes, the new version will be posted here with a new date. A change that reduces your privacy will be called out in the extension before it takes effect.

## Limited Use

Nicely's use of information received from Google APIs and Gmail pages follows the Chrome Web Store User Data Policy, including the Limited Use requirements.

## Contact

Questions or requests: hello@averystudio.org

Nicely is made by Avery Studio.

Source code: https://github.com/joydai2026-del/nicely
