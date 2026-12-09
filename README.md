# Missy and a Matchy

An endless sort puzzle: drop a piece on the same shape or the same colour, and fill a column to make a set.

Play: https://schmackos-nz.github.io/missy-and-a-matchy/

Single file (`index.html`), no build. Push `main` to update GitHub Pages.

## Playtest feedback

The in-game "Report a bug or idea" form posts to `worker/` (a Cloudflare Worker at
`missy-feedback.salostuce.workers.dev`). The worker sends each report to Discord and files it
as an issue here, labelled `playtest` and `bug` or `idea`. The webhook URL and GitHub token
live only in the worker, never in the page.

Repo secrets the worker deploy needs:

- `CLOUDFLARE_API_TOKEN`: lets the workflow deploy the worker
- `DISCORD_WEBHOOK_URL`: the channel's webhook
- `GH_ISSUES_TOKEN`: a fine-grained token with Issues read and write on this repo only

## Discord bot

The same Worker is also a Discord bot. Every minute it reads the feedback channel. Anything a person types there (not webhook posts, not bots) becomes a GitHub issue labelled `playtest` and `discord`, and the bot replies with the link and reacts ✅. A reply to a report is added to that report's issue as a comment. Start a message with `//` to chat without logging it.

It needs two more repo secrets: `DISCORD_BOT_TOKEN` (the bot's token, with the Message Content intent turned on) and `DISCORD_CHANNEL_ID` (the feedback channel). Until both are set, the deploy ships only the form relay.
