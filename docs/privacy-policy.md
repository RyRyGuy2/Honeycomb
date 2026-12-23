# Honeycomb privacy policy

*Version of 22 December 2026. Draft: the maintainers still need to review it, and it is not legal advice.*

## Summary

- Honeycomb runs on your computer. It has no servers, no analytics, no ads and no tracking.
- The maintainers never receive your chats, files, API keys, name or email.
- Your messages go only to the AI connectors you choose.
- Signing in with Google is optional. Everything works without it.
- You can copy or delete your data at any time in Settings.

This summary is part of the policy. The sections below give the details.

## Who this policy covers

"Honeycomb" is the free, open-source desktop app at <https://github.com/RyRyGuy2/Honeycomb>. "We" means the people who maintain that project. This policy covers the app only. It does not cover the AI providers, Google, GitHub or other services you use with it, which have their own policies.

## What Honeycomb keeps on your computer

| What | Why |
| --- | --- |
| Chats, workflows, agent graphs, documents and checkpoints | To show and continue your work |
| The names and locations of projects you add | To open them for you |
| Settings, and token and cost counts for each run | To remember your choices and show usage |
| API keys you enter | To connect to the services you set up |
| Your name, email and a scrambled Google account ID, if you sign in | To show who is signed in and open that person's data |
| The version of the terms you accepted | To ask again only when they change |
| A log of app errors | To help you report a problem. It is never sent anywhere |

We cannot see any of this. Honeycomb does not ask for sensitive details such as health information, government IDs or payment cards. Please don't put them in chats.

## What leaves your computer

| When | Who receives it | What they receive |
| --- | --- | --- |
| You send a message or start an agent | The connector you chose, such as Claude Code, Codex or OpenRouter, and its AI provider | Your message, earlier messages in the chat, and project files or command output the agent reads |
| Honeycomb checks a connector's models or remaining usage | That connector's provider | Your sign-in or API key for that provider, if it needs one. Some public model lists, from OpenCode and Kilo, are fetched without a key |
| You sign in with Google | Google | That you are signing in to Honeycomb |
| An installed copy checks for updates, once a day | GitHub | A request for the latest version number. You can turn this off in Settings → Updates |
| You install a connector | Its publisher and download host | A normal download request |
| You write a problem report | Everyone: reports on GitHub are public | Only what you type. Honeycomb never fills in or sends a report for you |

As with any internet connection, these services see your IP address. Each handles what it receives under its own privacy policy and your settings with it, including whether it uses your messages to train AI models. Check those settings before you share private work.

An agent can also use the internet or run commands when you allow it to work on a project. What it contacts depends on your request, the connector and its settings.

**We do not sell or share personal data, and do not use it for advertising or to train AI models.** We have none of it to hand over to companies or governments.

## Google sign-in

This section describes everything Honeycomb does with Google user data.

- **What it asks for:** only Google's basic sign-in permissions, `openid`, `email` and `profile`. It cannot read your Gmail, Drive, contacts or anything else.
- **What it receives:** your name, email address, account ID and basic profile details such as a link to your picture.
- **What it keeps:** your name, your email and a scrambled form of the account ID, on your computer only. The rest is dropped straight away, along with the access Google granted.
- **What it uses them for:** showing who is signed in and opening that account's data. Nothing else.
- **Who it shares them with:** nobody.
- **Your password:** you type it on Google's own page in your browser. Honeycomb never sees it.
- **What we see:** Google may show us overall numbers, such as how many sign-ins there were. We do not see who signed in.

To remove these details, use Settings → Factory reset while signed in. To disconnect Honeycomb from your Google account, go to <https://myaccount.google.com/connections>.

## How your data is protected

- **API keys** you enter are encrypted with your operating system's own credential protection. Honeycomb refuses to save a key if that is not available, and never shows a saved key again.
- **Connections** to online services use encryption (HTTPS). Honeycomb refuses to set up a connection that would send your key over the internet without it.
- **Accidental leaks:** Honeycomb looks for common types of key and warns you before one is sent in a chat message or applied to your project by an agent. It also removes them from logs, error messages and exports. It cannot recognize every key.
- **Backups** are off until you turn them on, and are encrypted with a passphrase only you know.

**What this does not protect against:** chats and other data are not encrypted. Someone who can use your computer account, or harmful software running in it, can read them and may be able to use your saved keys. Lock your computer, keep it updated and turn on disk encryption, such as BitLocker or FileVault. No security is perfect.

**If something goes wrong:** we hold no user data, so there is no central store that could be breached. If we learn of a flaw in Honeycomb that puts your data at risk, we will publish a security notice and the fix on GitHub without undue delay. If you think a key was exposed, cancel it with its provider and make a new one.

## Accounts on a shared computer

Each Google account has its own chats, projects, workflows, settings and API keys. They are not copied to other computers. Signing out hides them but does not encrypt or delete them. For real privacy between people, use separate computer accounts.

Tools such as Claude Code and Codex keep their own sign-ins and history outside Honeycomb. These are shared by everyone who uses the same computer account.

## How long data is kept

Honeycomb keeps your data until you delete it. Uninstalling the app does not delete it. The error log is limited to about 2 MB, and the newest seven daily backups are kept.

## Your choices and rights

- **See or copy your data:** Settings → Your data → Export my data. Keys are left out.
- **Correct it:** edit it in the app. Your name and email update when you next sign in with Google.
- **Delete one chat:** right-click it and choose Delete chat.
- **Delete everything:** Settings → Factory reset. This erases the data of the account you are using, signs you out and removes your name and email. Other accounts on the computer are not affected. Project files, worktrees with your edits, exports, backups and data kept by other tools stay until you delete them.
- **Stop using Google sign-in or update checks:** you can do so at any time, and the rest of the app keeps working.

Privacy laws, such as the GDPR in Europe and the UK and state laws in the US including California's, may give you rights to see, correct, delete, move or limit the use of your personal data, to object, and to complain to your data protection authority. Because your data is on your own computer, you can do most of this yourself with the steps above, and we will never treat you differently for it. For data an AI provider, Google or GitHub holds, ask them.

Where the law asks for a legal reason to use personal data: Honeycomb uses it on your computer to provide the features you ask for, uses Google sign-in only when you choose it, and checks for updates because keeping the app secure is in everyone's interest.

The services you connect to may handle your data in other countries. Their policies explain how they protect it.

## Children

Honeycomb is not made for children, and nobody under 13 may use it. Some countries set a higher age for agreeing to online services. Honeycomb asks you to confirm your age and does not store your birth date. Many AI providers require users to be 18.

## Changes to this policy

When this policy changes in a way that matters, Honeycomb shows it to you and asks you to agree again before you continue. We will not start using your data in a new way without that. Earlier versions are in the [project's history](https://github.com/RyRyGuy2/Honeycomb/commits/main/docs/privacy-policy.md).

## Contact

Ask questions at <https://github.com/RyRyGuy2/Honeycomb/issues>. Issues are public, so leave out private details. For a private question, say only that you have one, and a maintainer will arrange another way to talk. To report a security problem, follow the [security policy](https://github.com/RyRyGuy2/Honeycomb/blob/main/SECURITY.md).

*Parts of this policy are adapted from [GitHub's site policies](https://github.com/github/site-policy), which are dedicated to the public domain under CC0 1.0. GitHub has not reviewed or endorsed it.*
