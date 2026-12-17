# @actual-app/mcp-server

An [MCP (Model Context Protocol)](https://modelcontextprotocol.io) server that
gives AI assistants (Claude, Dahlia, Codex, any MCP client) full **read and
write** access to your Actual Budget data.

Built on [`@actual-app/api`](../api), so it works with both local budget files
and budgets on a self-hosted sync server. It exposes ~70 tools: one dedicated
tool per API method plus a generic `run_query` escape hatch for anything else.

## Install & build

```bash
# from the repository root
yarn install
yarn build:mcp
```

The self-contained server binary is `packages/mcp-server/dist/index.cjs`
(`node_modules/.bin/actual-mcp` once linked/published). It bundles
`@actual-app/api` and loot-core, and carries the database migrations next to
it, so it runs anywhere Node 22+ does.

## Configuration

All configuration comes from environment variables (the same ones
`@actual-app/api` uses):

| Variable                  | Purpose                                                        |
| ------------------------- | -------------------------------------------------------------- |
| `ACTUAL_DATA_DIR`         | Local mode: directory with your budget files                   |
| `ACTUAL_SERVER_URL`       | Server mode: URL of a running Actual sync server               |
| `ACTUAL_PASSWORD`         | Server password                                                |
| `ACTUAL_SESSION_TOKEN`    | Server session token (instead of password)                     |
| `ACTUAL_BUDGET_SYNC_ID`   | Budget to open (file id locally, sync id on the server)        |
| `ACTUAL_BUDGET_PASSWORD`  | Password of an encrypted server budget                         |
| `ACTUAL_MCP_READONLY`     | `1` disables every write tool                                  |
| `ACTUAL_MCP_IMPORT_DIR`   | Confine `filepath` imports (`import_statement`, `import_budget`) to this directory |
| `ACTUAL_MCP_VERBOSE`      | `1` restores loot-core's verbose logging (stderr)              |
| `ACTUAL_MCP_TLS_INSECURE` | `1` accepts self-signed TLS certs (self-hosted servers)        |
| `ACTUAL_MCP_HTTP_PORT`    | Serve streamable HTTP on this port instead of stdio            |
| `ACTUAL_MCP_HTTP_TOKEN`   | Bearer token required in HTTP mode (server refuses to start without it) |
| `ACTUAL_MCP_MAX_BODY_BYTES` | Max HTTP request body in bytes (default `10485760` = 10 MiB) |

Without `ACTUAL_BUDGET_SYNC_ID` the most recently opened budget is loaded
automatically.

> **Local mode + desktop app**: Actual keeps its SQLite database open in WAL
> mode, so the MCP server can open the same file. To be safe, prefer server
> mode (`ACTUAL_SERVER_URL` + password) when the desktop app is running, or
> run the MCP server against a separate copy of the data directory.

## Usage

### stdio (default — Claude Code, Claude Desktop, most agents)

```json
{
  "mcpServers": {
    "actual": {
      "command": "node",
      "args": ["/path/to/actual/packages/mcp-server/dist/index.cjs"],
      "env": {
        "ACTUAL_DATA_DIR": "/path/to/actual-data"
      }
    }
  }
}
```

Server mode:

```json
{
  "mcpServers": {
    "actual": {
      "command": "node",
      "args": ["/path/to/actual/packages/mcp-server/dist/index.cjs"],
      "env": {
        "ACTUAL_SERVER_URL": "http://localhost:5006",
        "ACTUAL_PASSWORD": "my-password",
        "ACTUAL_BUDGET_SYNC_ID": "my-budget-sync-id"
      }
    }
  }
}
```

### HTTP (remote clients / agents on another host)

```bash
ACTUAL_SERVER_URL=http://localhost:5006 ACTUAL_PASSWORD=... \
ACTUAL_MCP_HTTP_TOKEN=$(openssl rand -hex 32) \
  node packages/mcp-server/dist/index.cjs --http-port 3000
# endpoint: http://127.0.0.1:3000/mcp
# every request must send: Authorization: Bearer <ACTUAL_MCP_HTTP_TOKEN>
```

HTTP mode fails closed: without `ACTUAL_MCP_HTTP_TOKEN` the server refuses to
start. It binds to `127.0.0.1` only, requires the bearer token on every
request (including `GET`), rejects non-loopback `Host`/`Origin` headers
(DNS-rebinding protection), and caps request bodies at 10 MiB by default
(`ACTUAL_MCP_MAX_BODY_BYTES`).

## Tool overview

Amounts are **integers in minor units** (₱125.50 → `12550`); the
`amount_to_integer` / `integer_to_amount` tools convert both ways. Entities are
referenced by their UUID ids; `get_id_by_name` resolves names to ids.

**Read** — `list_budgets`, `get_accounts`,
`get_account_balance`, `get_account_groups`, `get_transactions`,
`get_categories`, `get_category_groups`, `get_payees`, `get_common_payees`,
`get_rules`, `get_payee_rules`, `get_schedules`, `get_schedule_dates`,
`get_tags`, `get_budget_months`, `get_budget_month`,
`get_category_template_amount`, `get_category_automations`,
`get_category_automation_cleanup`, `get_automation_cleanup_groups`, `get_note`,
`get_preferences`, `get_dashboard_pages`, `get_dashboard_widgets`,
`get_server_version`, `get_id_by_name`, `export_budget`,
`run_query` (generic AQL).

**Write** — `load_budget` (switching the session budget is treated as a
write, so it is also disabled in read-only mode and cannot escape an
operator-pinned `ACTUAL_BUDGET_SYNC_ID`), `sync`, `import_budget`,
`create/update/delete` for accounts, account groups, categories,
category groups, payees, rules, schedules, tags; `add_transactions`,
`import_transactions`, `update_transaction`, `delete_transaction`,
`merge_transactions`, `merge_payees`, `close_account`, `reopen_account`,
`set_budget_amount`, `set_budget_carryover`, `apply_category_template`,
`hold_budget_for_next_month`, `reset_budget_hold`, `update_note`,
`set_preference`, `set_category_automations`,
`set_category_automation_cleanup`, `create_automation_cleanup_group`,
dashboard page create/rename/delete/reset, `run_bank_sync`,
`import_statement`.

### `run_query`

Escape hatch with full read access to the AQL schema (accounts, transactions,
categories, payees, schedules, rules, notes, ...):

```json
{
  "name": "run_query",
  "arguments": {
    "query": {
      "table": "transactions",
      "filter": { "account": "<account-id>", "date": { "$gte": "2026-01-01" } },
      "select": "*",
      "orderBy": { "date": "desc" },
      "limit": 50
    }
  }
}
```

### `import_statement` — GoTyme / GCash / Maya

GoTyme, GCash and Maya do not expose personal open-banking APIs, but all can
export their transaction history (GCash via the emailed "Request Transaction
History" CSV, GoTyme via e-statement PDFs, Maya via in-app exports).
`import_statement` parses and imports those files with reconciliation:

```json
{
  "name": "import_statement",
  "arguments": {
    "accountId": "<account-id>",
    "filepath": "/downloads/gotyme-statement.pdf",
    "dryRun": true
  }
}
```

- **GoTyme e-statement PDFs** are auto-detected: both the everyday "Deposit
  account" and "GoalSave" savings layouts, with multi-line description cells,
  thousands-separated amounts, and PDFs that hold several statements back to
  back (multiple savings goals). Balances and every row are reconciled on
  import; re-importing the same PDF is a no-op (statement doc id + row index
  form the dedup id).
- **Maya e-statement PDFs** are auto-detected too: "Consumer Savings"
  statements (signed amounts, `Reference ID` + time lines, running-balance
  chain validated on import) and "Maya Black Credit Card" statements
  (transaction/posting date pairs, wrapped descriptions, foreign-currency
  lines; previous balance + rows validated against the total due, with
  overpaid months clamped to 0). Credit-card amounts are sign-flipped into
  Actual convention (purchases out, bill payments in).
- **CSV presets** (`gcash`, `gotyme`, `maya`) cover the common column layouts;
  every mapping (`dateColumn`, `payeeColumn`, `debitColumn`, ...) can be
  overridden per call since the apps occasionally change their export formats.
- `dryRun: true` returns the parsed transactions **plus a write-free match
  preview** (`preview.added` / `preview.updated`) showing exactly which
  existing transactions would be merged — handy for comparing manual entry
  against a bank statement before importing.

## Security

- In read-only mode (`ACTUAL_MCP_READONLY=1`) every write tool is disabled.
- `filepath` arguments to `import_statement` / `import_budget` are confined
  to `ACTUAL_MCP_IMPORT_DIR` (realpath-resolved, symlinks included) when
  that variable is set, and parse errors never echo file contents. When it
  is unset, `filepath` is unrestricted — that is only safe for the
  operator-trusted local stdio transport; set it whenever the server is
  reachable by anyone else (e.g. HTTP).
- Import payloads are size-capped: statement base64/files 25 MiB, budget
  imports 200 MiB, CSV records 1 MB with at most 100k rows, statement PDFs
  at most 200 pages.
- stdio is local-only; the HTTP transport binds to `127.0.0.1`, refuses to
  start without `ACTUAL_MCP_HTTP_TOKEN`, and requires that bearer token on
  every request. Keep it on loopback (or behind a TLS reverse proxy) if you
  expose it remotely.

- Anyone with access to the server has the same power as the budget owner:
  the same trust model as the Actual API itself.

## Development

```bash
yarn workspace @actual-app/mcp-server test
yarn workspace @actual-app/mcp-server typecheck
```
