# Screvi Sync

Sync your Screvi highlights into Obsidian. Whatever you have collected in [Screvi](https://screvi.com/), from Kindle, Kobo, Apple Books, Readwise and the web, lands in your vault as markdown, organized by source.

## Features

- **Automatic Sync**: Automatically sync your highlights at regular intervals
- **Manual Sync**: Sync on-demand with a single click
- **Organized by Source**: Highlights are automatically organized by source type (books, articles, tweets, etc.)
- **Properties on every note**: Each note starts with a properties block (`title`, `author`, `type`, `source`, and a `screvi` link back to the source), so Properties, Dataview and Bases can use it. The author is a link when author auto-linking is on.
- **Page and location**: Each highlight shows its page number, or its Kindle location when there is no page.

Notes created by version 1.0.5 or earlier keep their old format. To get the new one for everything, delete the Screvi folder in your vault and run **Full sync** from the plugin settings. Text you typed into those notes inside Obsidian is not restored by a sync.


## Full-text articles

Screvi can also bring the full text of the articles you save into your vault, so you can read, search and link them offline. It is off until you turn it on in **Settings → Screvi Sync → Full-text articles**.

![An article note with its properties, highlights and full text](docs/images/full-text-note.png)

- **Which articles.** By default, articles you give the tag `obsidian` in Screvi. You can pick all saved articles, articles with highlights, articles by reading status, or a custom query such as `tag=reading&home_status=later`.
- **One note per article.** The text goes into the same note as the article's highlights, in `Articles/` (videos in `YouTube/`). A note the plugin made before for that article's highlights is reused in place, so you never get a second copy. Each note has a `screvi_id` property.
- **Images and PDFs.** Images in an article and saved PDFs are downloaded once into `Attachments/`, so notes work offline. You can turn this off.
- **Template.** The synced part of a note is rendered from a template you can change, with `content`, `highlights`, `title`, `author`, `url`, `tags` and `summary`. Omnivore-style `{{{content}}}` works too.
- **Skipped sites.** List sites under **Skip these sites** to keep their articles out, such as a newsletter: `tldr.tech, tldrnewsletter.com`. Notes you already have stay and keep updating. Each site must match exactly, so an article you saved through a link on `tracking.tldrnewsletter.com` still syncs. Highlights you make in a skipped article still sync, as an ordinary highlight note.
- **Deleted in your vault.** When you delete an article note, or move it out of the Screvi folder, the plugin does not write it again. To get one back, run **Bring back a deleted article note**.
- **Deleted in Screvi.** When you delete an article in Screvi its note stays, and gains a `screvi_deleted` property with the date.
- **Desktop by default.** Full-text sync runs on desktop. On a phone or tablet you can turn it on for that device in the same settings. If your vault syncs between devices, letting one device write article notes avoids conflicting copies.

![Full-text settings](docs/images/full-text-settings.png)

### Your edits are kept

The plugin only writes between two markers it puts in each note, `%%screvi:start …%%` and `%%screvi:end …%%`. They are comments, so they are hidden in Reading view. Everything outside them is yours: properties you add or change, text above, and the **Notes** section below.

![The end marker, with the user's own notes below it](docs/images/full-text-markers.png)

- If you edit the text between the markers, the plugin sees that and leaves the whole note alone from then on, and the sync summary tells you. To take updates again, delete the note, sync, then run **Bring back a deleted article note**, and a fresh one is written.
- If you remove both markers, the note is entirely yours and the plugin never writes to it again.
- A sync that finds nothing new changes no files.

Commands: **Sync full-text articles** runs only the article sync. **Re-sync all full-text articles** fetches every article again, and still never overwrites an edited note or brings back a deleted one. **Bring back a deleted article note** lists the notes you deleted and writes the one you pick, or all of them.

## Installation

From the [Obsidian community plugin store](https://obsidian.md/plugins):

1. Open Obsidian Settings
2. Go to Community Plugins
3. Click "Browse" and search for "Screvi Sync"
4. Click Install, then Enable

### Manual installation

You can also install straight from a GitHub release:

1. Download both files from the [latest release](https://github.com/pedroaraujo74/screvi-obsidian-plugin/releases/latest):
   - `main.js`
   - `manifest.json`
2. In your vault, create the folder `.obsidian/plugins/screvi/` (the folder name must be exactly `screvi`).
3. Move the two downloaded files into that folder.
4. In Obsidian, open **Settings → Community plugins**. Make sure **Restricted mode** is off, then click the reload icon next to **Installed plugins**.
5. Enable **Screvi Sync** in the list.

To update later, repeat steps 1–3 with the new release files and reload Obsidian.

## Setup

1. Get your Screvi API key from [screvi.com/settings/api](https://app.screvi.com/settings/api)
2. Open Plugin Settings
3. Enter your API key
4. Configure sync preferences (optional)
5. Click "Sync Now" to get started

## Requirements

- A Screvi account with an active trial or subscription

## Network use and privacy

The plugin connects to `https://api.screvi.com` to read your highlights. It uses your API key from the settings tab for authentication and sends no other data.

When **Auto sync** is enabled (default: on, every 2 hours), the plugin polls `api.screvi.com` on a timer in the background to fetch new highlights. You can change the interval, or disable auto-sync entirely and trigger syncs manually, in **Settings → Screvi Sync**.

With **Full-text articles** turned on (default: off), the plugin also reads the full text of the articles you chose from `api.screvi.com`, and writes it into your vault. If **Download attachments** is on, it also downloads the images in those articles and their PDF files from wherever they are hosted: the article's own website, an image CDN, or Screvi's file storage. Those requests go straight to that host, without your API key, and that host can see your IP address, as it would when you open the article in a browser. Turn **Download attachments** off to keep notes linking to the images instead.

No analytics, telemetry, or other third-party services are contacted.
