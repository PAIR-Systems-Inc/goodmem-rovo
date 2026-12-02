# GoodMem for Rovo

Find GoodMem memories in Atlassian Rovo Search and ask Rovo Chat questions about them. This open-source Forge app publishes a document to Teamwork Graph for each completed memory the connector can read in a selected GoodMem space. Rovo indexes and ranks the published documents.

**Choose a space you can share with the entire Atlassian workspace.** Everyone in the workspace can search the published copy. The connector uses a GoodMem service credential and assigns workspace-wide access to each document. GoodMem user permissions and permissions on the original source link still govern direct access to those systems.

## Install on a development site

You need Node.js 22 or 24, an Atlassian account with Forge access, and an HTTPS GoodMem instance reachable from Forge. Give the connector key `LIST_MEMORY` on the selected space and `READ_MEMORY` on the memories you want to publish.

```sh
git clone https://github.com/PAIR-Systems-Inc/goodmem-rovo.git
cd goodmem-rovo
npm ci
npm run check
cp manifest.template.yml manifest.yml
npm run forge -- login
npm run forge -- register "GoodMem for Rovo"
```

The Forge command downloads Atlassian's CLI on first use. Registration writes your app ID to the local, git-ignored `manifest.yml`. Keep this file for subsequent deployments. For a self-hosted instance or a hostname outside `*.cloud.goodmem.ai`, add its exact HTTPS origin under `permissions.external.fetch.backend` in that file before deploying.

```sh
npm run forge -- lint
npm run forge -- deploy --environment development
npm run forge -- install --demo-site --product jira --environment development
```

**A paid Jira subscription is optional for development.** Forge can provision a development site with enterprise Jira and Rovo. Sites last 90 days by default. Run `npm run forge -- site provision` to create one separately. To use an existing Rovo-enabled Jira Cloud site, replace `--demo-site` with `--site your-site.atlassian.net`. [Atlassian demo-site guide](https://developer.atlassian.com/platform/forge/provision-a-demo-development-site/)

1. In Atlassian Administration, open **Apps → Sites → your Jira site → Connected apps**. Select the installed app, open **Connections**, and connect **GoodMem**.
2. Enter the instance URL, the space UUID, and the read-only GoodMem API key. Validation checks that the key can list the space. An empty space is valid.
3. A successful connection queues its first scan. Search Rovo for the title or a distinctive sentence in a completed text memory. Open the result and ask Rovo Chat about the same sentence. Atlassian indexes accepted documents asynchronously. [Atlassian connector setup](https://developer.atlassian.com/platform/forge/manifest-reference/modules/teamwork-graph-connector/)

## What Rovo can search

| GoodMem content | Published to Teamwork Graph |
| --- | --- |
| Plain text, Markdown, CSV and JSON stored inline | Title and up to 32 KiB of UTF-8 text. The app reads a byte range from GoodMem. |
| Any memory with a string `metadata.extracted_text` | Up to 32 KiB of that supplied text. This field takes precedence over the inline body. |
| Binary files and external references without supplied extracted text | A document with its title and available description. The connector doesn't download the referenced file or run OCR. |
| Pending, processing or failed memories | These become eligible when GoodMem reports `COMPLETED`. |

The connector takes the title from `metadata.title`, `filename`, `name`, or the first line of text. It uses an HTTPS source link from `metadata.source_url`, `webUrl`, `web_url`, `url`, or `originalContentRef` when available. Provide a durable permalink readers can open. Otherwise, the result opens the GoodMem console at its containing space. A result can be visible in Rovo even when the original source requires a separate sign-in.

## Sync, permissions, and deletion

- Each connection selects one space. Forge queues a scan when the admin connects or edits it. An hourly trigger schedules subsequent full scans. Background jobs process one page at a time and run serially per connection.
- Each memory has a stable document ID within the connection and source space. The worker compares document fingerprints, publishes changes, checks for per-document rejections, and advances its checkpoint after a successful page. Retries can replay the page.
- After a full listing, the connector rechecks previously published memories missing from that listing. It removes documents for deleted, inaccessible, or ineligible memories. Changing the configured space also removes documents from the previous selection. Removal and search indexing are asynchronous.
- When a key expires or a connection-wide request fails temporarily, the worker retains its checkpoint and retries. Previously published documents can remain visible during the outage. To withdraw the corpus, disconnect it in Atlassian Administration. Atlassian removes the connection's ingested data, and the app clears its credential, checkpoints, and inventory. [Atlassian deletion requirements](https://developer.atlassian.com/platform/teamwork-graph/connector-requirements-and-best-practices/)
- Forge secret storage holds the API key. Regular Forge storage holds connection IDs and sync bookkeeping. The connector sends selected content and metadata to Atlassian and omits credentials and document text from its own logs.

## Verify a deployment

Use a dedicated shared test space. Create a text memory with a unique sentence, a title and a source URL. Confirm the title and sentence appear in Rovo, and the result opens that URL. Edit the title or add a second memory, then delete the first one. Confirm the next scan and Rovo indexing reflect both changes. Check Forge logs for sync failures with `npm run forge -- logs --environment development`.

`npm run check` type-checks the app, validates the registration template using Atlassian's manifest validator, and exercises the connector lifecycle, partial writes, pagination and deletion with simulated Forge services. The source read and deletion paths have also been exercised against a disposable GoodMem v1.0.343 server. Live Rovo visibility requires a deployed app and a connected Jira site.

## License

Apache License 2.0. See [LICENSE](LICENSE).
