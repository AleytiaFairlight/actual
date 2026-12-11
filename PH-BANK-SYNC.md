# Philippine bank sync: GoTyme, GCash & Maya

Findings and plan for adding bank sync for the three Philippine institutions to
this fork. Written December 2026 against `master` @ `5359007`.

## 1. How bank sync works in Actual

Actual is local-first: transactions live in a SQLite budget file, and bank sync
is a pull pipeline layered on top of it.

```
desktop-client (link UI, "Bank Sync" button)
   │  send('*-accounts' / 'sync-account')
   ▼
loot-core  packages/loot-core/src/server/accounts/sync.ts
   │  account.account_sync_source ∈ { goCardless, simpleFin, pluggyai,
   │                                 enableBanking, akahu }   (bank-sync.ts)
   │  POST <server>/<provider>/...   (server-config.ts)
   ▼
sync-server  packages/sync-server/src/app-<provider>/ (Express routers)
   │  stored credentials → upstream provider API (GoCardless, SimpleFIN
   │  bridge, Pluggy.ai, Enable Banking, Akahu)
   ▼
upstream provider → normalized transactions → reconcileTransactions()
   (imported_id dedup + fuzzy matching, rules, payees)
```

Key facts that shape every integration decision:

- The provider set is a closed union:
  `SYNC_PROVIDERS` in `packages/loot-core/src/types/models/bank-sync.ts`
  (`goCardless | simpleFin | pluggyai | enableBanking | akahu`), mirrored in
  `BUILT_IN_BANK_SYNC_PROVIDERS` in the desktop client.
- The wire protocol between loot-core and the sync server is tiny and stable:
  `/accounts`, `/transactions`, `/status`, plus a couple of link endpoints. A
  provider only needs to answer those endpoints with a normalized
  `BankSyncResponse`.
- **SimpleFIN is the most flexible provider.** Its setup token encodes a claim
  URL, the server claims an access key, then polls a small JSON API
  (`/accounts`, `/transactions`). The bridge URL comes from the token itself,
  so a self-hosted SimpleFIN-compatible bridge plugs in with **zero client
  changes**, and SimpleFIN already supports batch sync and per-budget-file
  credentials.
- Statement files (CSV/QIF/OFX) import through the generic CSV importer with
  field mapping (`parseFile` → `reconcileTransactions`), no bank-specific code.

## 2. The Philippine reality (as of Dec 2026)

- **No open banking mandate.** The BSP Open Finance Framework is opt-in; only
  BPI and UnionBank historically exposed consumer APIs. There is no PSD2-style
  requirement forcing GCash/GoTyme/Maya to provide access.
- **GoTyme Bank** (GoTyme Bank Corporation, runs on Mambu core): no public
  developer portal or documented consumer API. Statements are requested
  in-app and delivered as PDF e-statements; the app can export transaction
  history.
- **GCash** (Mynt, e-money wallet — not a deposit account): no personal
  statement API. "Request Transaction History" in the app emails a CSV of
  transactions. GCash Business APIs are merchant-facing (collections,
  disbursements) and do not cover personal wallet statements.
- **Maya** (Maya Bank + Maya Wallet): no consumer statement API. Maya Business
  APIs are merchant-facing. The app offers transaction history export and
  e-statements.
- **Aggregators:**
  - **GoCardless Bank Account Data** lists Philippines as a covered market
    (Open Banking Tracker), but is closed to new signups per Actual's docs,
    and coverage of these three wallets specifically is unverified.
  - **Brankas** is the leading PH open-finance provider (BPI, UnionBank,
    partner banks/e-wallets); onboarding is a business agreement and coverage
    of GCash/GoTyme/Maya consumer statements is not publicly confirmed.
  - **Synci** is a SimpleFIN-compatible managed bridge that advertises
    app-based connectors for GoTyme (and GCash/Maya-class wallets) plus MCP
    access; it plugs into Actual via the existing SimpleFIN setup-token flow.
  - Plaid, Belvo, MX: no PH coverage for these wallets.
- All three apps allow exporting transaction history one way or another
  (GCash CSV by email, GoTyme/Maya in-app), so **statement import is available
  today with zero integration risk**.

## 3. Options

| Option | Effort | Reliability | Notes |
| --- | --- | --- | --- |
| A. CSV statement import (works today) | none | high (manual) | Generic CSV importer + field mapping; automate via `import_statement` in the new MCP server or a cron script |
| B. Self-hosted SimpleFIN-compatible bridge | low–medium | high | Zero changes to Actual's client; inherits batch sync, per-file credentials, auto-sync; bridge parses app exports or unofficial app APIs |
| C. Native `phwallets` provider in this fork | high | high (if backend is stable) | First-class UI branding; must still be backed by a data source (bridge or Brankas); fork must keep merging upstream |
| D. GoCardless provider as-is | none | unknown | Only viable if GoCardless PH coverage includes the three; closed to new signups |
| E. Brankas Direct native provider | high | medium–high | Proper consent-based API, but business onboarding + unconfirmed wallet coverage; revisit if they add GCash/Maya/GoTyme |

## 4. Recommendation

**Phase 1 — today: statement import (Option A).**
All three institutions can export transaction data. Ship GCash/GoTyme/Maya
presets so the files import with one tool call. In this fork this is done and
deployed: the MCP server's `import_statement` tool
(`packages/mcp-server/src/statement-import.ts`,
`packages/mcp-server/src/gotyme-pdf.ts`) parses and reconciles

- GoTyme e-statement **PDFs** (everyday "Deposit account" and "GoalSave"
  layouts, multi-line description cells, multi-statement PDFs, balance
  reconciliation, doc-id dedup),
- Maya e-statement **PDFs** ("Consumer Savings" with running-balance chain
  validation, and "Maya Black Credit Card" with previous-balance/total-due
  validation and sign flipping; late-posted rows dated before the period
  start are handled),
- GCash / GoTyme / Maya **CSV** exports (preset column mappings,
  auto-detection, per-call overrides).

`dryRun: true` returns a write-free match preview, which makes manual-entry
audits easy: import a statement and see exactly which existing transactions
would merge. (Validated Dec 2026 against a live server: GoTyme 544 deposit +
123 savings rows imported, 90 merged with existing manual entries; Maya
822 savings + 426 credit-card rows imported, balances reconciling exactly
to the statements.)

**Phase 2 — the real "bank sync" (Option B, recommended).**
Run a self-hosted SimpleFIN-compatible bridge with connectors for the three
providers:

- GCash: parse the emailed transaction-history CSV (drop a file in a watched
  folder or forward the email attachment).
- GoTyme / Maya: parse in-app exports; later, unofficial app APIs if they hold
  up (fragile by nature, isolated in the bridge).
- Bridge implements the SimpleFIN claim-token/access-key flow
  (`/auth/claim`, `/accounts`, `/transactions`), so in Actual you paste the
  bridge's setup token into the existing SimpleFIN provider — no fork changes
  required for the client, batch sync and per-budget-file credentials included.
- Optional fork touch: relabel the SimpleFIN provider card (description
  string in `useBuiltInBankSyncProviders.ts`) as "SimpleFIN (incl. PH
  e-wallet bridges)" so it's discoverable.
- Alternatively pay for a managed bridge (Synci) if self-hosting the
  connectors is not worth it.

**Phase 3 — optional native provider (Option C).**
If branded, first-class UI is wanted (or for an upstream PR), add
`phwallets` following the Akahu/Pluggy.ai pattern end to end:

1. `packages/loot-core/src/types/models/bank-sync.ts` — add `'phwallets'` to
   `SYNC_PROVIDERS`.
2. `packages/loot-core/src/server/server-config.ts` — `PHWALLETS_SERVER`.
3. `packages/loot-core/src/server/accounts/sync.ts` — `downloadPhWalletsTransactions`
   + a dispatch branch in `syncAccount` (mirror `downloadAkahuTransactions`).
4. `packages/sync-server/src/app-phwallets/` — Express router exposing
   `/status`, `/accounts`, `/transactions`; store setup credentials via the
   secrets service; SSRF-guard upstream calls (see `app-simplefin`).
5. `packages/sync-server/src/app.ts` — mount the router; `load-config.js` —
   allowed-networks env var.
6. `packages/desktop-client/src/components/banksync/` —
   `bankSyncUtils.ts` (`BUILT_IN_BANK_SYNC_PROVIDERS`), a
   `usePhWalletsStatus` hook, a `phwallets-init` modal, an authorize helper
   (see `gocardless.ts`), and i18n strings; the provider card in
   `useBuiltInBankSyncProviders.ts`.
7. The backend itself (Brankas when coverage lands, or the Phase-2 bridge).

Back it with the Phase-2 bridge so the fork works even without an aggregator
contract.

**Not recommended now:** building scrapers for the apps' private endpoints
inside Actual itself (breaks constantly, ToS risk). Keep any scraping in the
bridge service where it can't destabilize the app.

## 5. Sources

- Actual docs: <https://actualbudget.org/docs/advanced/bank-sync> — supported
  providers and GoCardless limitations.
- Open Banking Tracker: GoTyme has no public developer portal/API;
  GoCardless lists PH coverage; Brankas is the PH open-finance leader.
- GCash/Maya/GoTyme help pages: statement export paths described above.
- SimpleFIN protocol: the setup-token/claim flow used by
  `packages/sync-server/src/app-simplefin` (this repo).
