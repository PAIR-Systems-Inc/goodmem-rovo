# GoodMem for Rovo

Find GoodMem memories in Atlassian Rovo Search. This open-source Forge app publishes a document to Teamwork Graph for each completed memory the connector can read in a selected GoodMem space. Rovo indexes and ranks the published documents.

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

The Forge command downloads Atlassian's CLI on first use. Registration writes your app ID to the local, git-ignored `manifest.yml`. Keep this file for subsequent deployments. The template permits GoodMem Cloud instance hosts under `*.app.goodmem.ai` and `*.cloud.goodmem.ai`. For other hosts, add the exact HTTPS origin under `permissions.external.fetch.backend` before deploying. If you already registered the app, merge template permission updates into your local manifest and preserve its app ID.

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

In a live Jira Cloud test on December 2, 2026, a search for a word unique to a GoodMem memory returned the **GoodMem Document** as the top result and showed the word in its preview. In a fresh Rovo Chat, a question that supplied only the document title returned the exact word and one citation. Its URL matched the source URL published to Teamwork Graph. The AI overview on the search page attributed the word to unrelated Confluence attachments.

The original fixture pointed its source URL at the GitHub repository. Chat displayed the repository’s title and GitHub icon for that citation. New fixtures use the connector’s GoodMem console link. For a citation readers can follow, use an instance with a reader-accessible console or provide a document permalink in a real memory’s `metadata.source_url`. Check the citation destination as well as its visible label.

Use a dedicated GoodMem test space. Set `GOODMEM_BASE_URL`, `GOODMEM_TEST_SPACE_ID`, and `GOODMEM_API_KEY` locally for the test operator. This key needs permission to create, read and delete the synthetic fixture. The installed connector keeps its own read-only key.

1. Run `npm run test:rovo -- seed`. It creates one text memory and waits for GoodMem to report completion. Save the printed UUID and body-only search marker. Seeding before connecting the space lets the initial scan pick up the fixture immediately.
2. Install the app on the demo site's Jira product and connect the space in Atlassian Administration. For an existing connection, allow time for the hourly scan and Atlassian indexing.
3. In **Rovo Search**, enter the printed marker. Confirm the title and console link from the seed output. If you seeded via a local address, the result uses the instance URL configured in Forge. In a fresh **Rovo Chat**, ask “What verification word is written in [exact fixture title]? Cite the document.” The chat check passes when the answer gives the marker and the citation links to the document.
4. For a command-line check, sign in to the same site with Atlassian's TWG CLI as a workspace user. Run `npm run test:rovo -- search <uuid>` with `GOODMEM_BASE_URL` and `GOODMEM_TEST_SPACE_ID` set to the values configured in Forge. It queries the live Rovo search service and checks the title and URL. It also recognizes the original GitHub fixture links. Set `TWG_SITE` to select the site or `TWG_BIN` to use a specific CLI executable. A missing result or incomplete coverage is inconclusive. [TWG CLI setup](https://developer.atlassian.com/platform/teamwork-graph/twg-cli/getting-started/installation/)
5. Run `npm run test:rovo -- cleanup <uuid>`. It checks the fixture's identity and space before deleting it in GoodMem. After the next successful scan and index refresh, check in Rovo that the previously observed result disappears. Inspect worker errors with `npm run forge -- logs --environment development`.

`npm run check` runs type, manifest and simulated-service checks. `npm run test:bundle` invokes the pinned Forge deployment compiler, downloads Atlassian's runtime and checks that every manifest handler loads from the resulting bundle. Neither command needs an Atlassian account. The live search check requires an authenticated site and a connected GoodMem space.

## License

Apache License 2.0. See [LICENSE](LICENSE).
