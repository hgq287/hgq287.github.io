---
slug: "snifleaf-sqlite-storage-design-log-viewer"
title: "Storage design for a SwiftUI log viewer: SQLite schema, indexes, and paging in SnifLeaf"
date: "2026-12-10"
excerpt: "A log viewer is an append-heavy table that the UI reads in a few fixed ways. Here's how I'd shape SnifLeaf's SQLite storage around those reads: small list rows, indexes that match the sorts, keyset paging, batched writes, and a plan for how data ages out."
tags:
  - SnifLeaf
  - SQLite
  - GRDB
  - SwiftUI
  - Architecture
series: snifleaf
seriesOrder: 3
---

[SnifLeaf](https://github.com/hgq287/SnifLeaf) is a free and open-source macOS app that captures HTTP and HTTPS traffic with mitmproxy and shows it in a native SwiftUI window.

A log viewer's storage should be shaped by how the UI reads it. New rows arrive all the time, and the UI reads them back in a handful of fixed ways. If the schema, the indexes, and the paging follow those reads, the database stays simple as the log grows.

Reading the code, I'd call today's storage the simple first version: one table holds everything, each column gets an index, and pages use OFFSET. That's easy to build. This post is about how it should evolve, with what SnifLeaf does today and what I'd recommend. For the app as a whole, see [SnifLeaf's architecture](/systems/snifleaf-architecture-design-decisions). For how rows get into the database, see [Inside SnifLeaf's capture pipeline](/systems/snifleaf-capture-pipeline-mitmproxy-json-lines-swiftui).

## 1. Goals and constraints

From the README: SnifLeaf saves captured requests in a local SQLite database so you can look at them later, and all data stays on your Mac.

The rest are my design assumptions, based on how the app works:

- **One writer, one reader, one user.** The capture stream writes and the UI reads, on the same Mac.
- **Append-heavy.** Rows are inserted and almost never updated, and deleted only when you clear the log.
- **Long sessions.** A capture can run for hours, so the table keeps growing.
- **Wide rows.** Each row holds headers and bodies. The addon replaces a body over 100 KB with a short note, but a row can still be many kilobytes.
- **Sensitive content.** The bodies are the private part of the data.

Non-goals: sharing the database between machines, analytics over months of history, and full-text search across bodies.

## 2. How the UI reads the data

Before talking about schema, list every read:

| Read | What it needs |
| :--- | :--- |
| Live Logs list | 50 rows per page, newest first or sorted by a column |
| Search, filter chips, host sidebar | A substring match, a method or status class, or one host |
| Status bar and top hosts | Counts by status class, average latency, busiest hosts |
| Inspector | One request in full |
| Benchmarks screen | Latency by category or endpoint over a time range |
| New rows | Rows arriving while you read |

Only the inspector needs headers and bodies, one row at a time. Everything else reads small columns over many rows.

**Why SQLite with GRDB.** These reads are why I'd keep it. Ordered pages, sorts by several columns, filters, counts, and grouping over a time range are SQL work, and SQLite does it in one local file, with plain SQL you can inspect through GRDB. Core Data and SwiftData put their own layer over the store, and in my view that makes the indexes behind specific sorts harder to see and shape. JSONL files are easy to append and to read in file order, but filtering, sorting by host, and counting would mean scanning the file or building your own indexes. A key-value store is built around lookups by key, not around sorting the same rows several ways. So the work is in shaping the schema and indexes, not in changing the store.

## 3. Schema: hot columns and heavy columns

**Today.** Everything is in one table, `log_entries`:

```sql
CREATE TABLE log_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp DATETIME NOT NULL,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    host TEXT NOT NULL,
    path TEXT,
    queryParams TEXT,
    requestSize INTEGER NOT NULL,
    responseSize INTEGER NOT NULL,
    statusCode INTEGER NOT NULL,
    latency DOUBLE NOT NULL,
    request_headers TEXT,
    response_headers TEXT,
    request_body_content BLOB,
    response_body_content BLOB,
    traffic_category TEXT NOT NULL COLLATE NOCASE
);
```

One table is the obvious place to start. The list query is `SELECT *`, though, so every page reads headers and bodies for all 50 rows, even though you open only a few.

**Recommended.** Split the hot columns from the heavy ones:

```sql
CREATE TABLE log_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp INTEGER NOT NULL,        -- Unix milliseconds
    method TEXT NOT NULL,              -- stored upper case
    url TEXT NOT NULL,
    host TEXT NOT NULL,                -- stored lower case
    path TEXT NOT NULL DEFAULT '',
    statusCode INTEGER,                -- NULL for a failed flow
    latency REAL NOT NULL,
    requestSize INTEGER NOT NULL,
    responseSize INTEGER NOT NULL,
    traffic_category TEXT NOT NULL
);

CREATE TABLE log_bodies (
    log_id INTEGER PRIMARY KEY REFERENCES log_entries(id) ON DELETE CASCADE,
    queryParams TEXT,
    request_headers TEXT,
    response_headers TEXT,
    request_body BLOB,
    response_body BLOB
);
```

List queries never touch `log_bodies`. The inspector loads one body row by id when you select a request.

Smaller choices in that sketch:

- **Integer timestamps.** GRDB stores a `Date` as text like `2026-12-08 12:03:06.000`. That sorts correctly, but an integer is smaller.
- **Normalized case.** Hosts are case-insensitive and methods are upper case by convention. Storing them that way at write time lets plain indexes serve the sorts. Section 5 explains why.
- **Path is never NULL.** An empty string is easier to page over than NULL.
- **A nullable status code.** That leaves room for failed flows, which the [architecture post](/systems/snifleaf-architecture-design-decisions) argues should be logged too.

The trade-off: each capture is two inserts in one transaction, and export has to join. `ON DELETE CASCADE` only works with foreign keys on, which GRDB turns on by default.

If you want a smaller first step, keep one table and stop selecting bodies in list queries. Load the full row by id when the inspector opens. `GRDBManager` already has `fetchLog(by:)`, but the app doesn't call it. You get most of the read benefit without a migration, but not cheap body deletion, which section 8 needs.

## 4. Indexes that follow the UI

**Today.** There is a unique index on `(timestamp DESC, id DESC)` for the default order, and one single-column index each on url, host, path, method, statusCode, latency, queryParams, requestSize, and responseSize. Indexing each column is a quick way to cover sorts you haven't designed yet. Every insert updates eleven b-trees, counting the table itself.

Some earn their place. The latency and size indexes can serve those sorts, because each index entry carries the rowid, so `ORDER BY latency, id` can walk the index in order. The host index serves the sidebar filter and the top hosts query. The url index can help the Benchmarks screen, which filters and groups by url, but not search, because a `LIKE '%x%'` match can't use an index. Nothing reads `queryParams` through its index.

**Recommended.** Start from the reads in section 2 and give each one the index it needs:

- One index per sort the UI offers, each ending in `id`, so a page always has a stable order.
- `(host, timestamp DESC, id DESC)` for the host sidebar. With only a host index, SQLite finds the host's rows and then sorts them in a temporary b-tree. The composite index gives them already in order.
- `(traffic_category, timestamp)` if the Benchmarks screen's category view gets used a lot.
- Drop the `queryParams` index, and the url index unless the Benchmarks screen needs it.

An append-heavy table pays for every index on every insert, so I'd keep the set small and tied to a real screen.

## 5. Collation

**Today.** The text sorts use `COLLATE NOCASE` on host, method, and path, but the indexes on those columns use the default binary collation. The two orders differ. Binary puts "Zebra" before "apple", NOCASE puts "apple" first. So SQLite can't walk the binary index for a NOCASE sort, and the query plan sorts in a temporary b-tree. An index created with `COLLATE NOCASE` makes the same plan walk the index instead. Sorting without case is right for these columns. It just needs matching indexes.

**Recommended.** Two fixes, and I'd use both:

- **Host and method: normalize at write.** Store hosts lower case and methods upper case. Then a binary sort is already case-insensitive, and plain indexes serve it.
- **Path: a NOCASE index.** Paths are case-sensitive in HTTP, so don't change what's stored. Give path an index with `COLLATE NOCASE` that matches the query.

One limit: NOCASE only folds ASCII letters. That's fine for hosts, methods, and most paths.

Search is separate. `LIKE` already ignores ASCII case, and a substring match can't use an index. If search across a large log becomes important, FTS5 on the list columns is the next step, with a second index to keep in sync.

## 6. Paging: OFFSET or keyset

**Today.** The list pages with `LIMIT 50 OFFSET n`. OFFSET is the natural first choice. To keep that working while new rows arrive at the top, the interactor adds one to its offset for each live row it inserts, and skips ids it already shows. Every page load also runs a `COUNT(*)` with the same filters.

The offset is only correct as long as the app sees every insert and every delete. OFFSET also makes SQLite step over all the skipped rows to reach a page, so later pages do more work than earlier ones.

**Recommended.** Keyset paging. Remember the sort value and id of the last row on screen, and ask for rows after it:

```sql
SELECT id, timestamp, method, host, path, statusCode, latency
FROM log_entries
WHERE (timestamp, id) < (?, ?)
ORDER BY timestamp DESC, id DESC
LIMIT 50;
```

The plan is a `SEARCH` on the timestamp index, so SQLite starts right at the next row. New rows at the top don't shift anything, so you can drop the offset bookkeeping.

It works for every sort, as long as the index ends in `id` and the sort column isn't NULL. That's one reason for `path NOT NULL` above. The nullable status code needs a query that handles NULL rows on purpose, for example by paging them as a separate group at the end.

Trade-offs: you can't jump to page 40, the cursor carries the sort key and the id, and each sort needs a matching index. For an infinite list, none of that hurts.

For the count, run it once when the filter changes, not on every page.

## 7. The write path

**Today.** Decoded entries are buffered and flushed at 100 entries or once a second. Then each entry is stored in its own unstructured `Task`, which ends in one `dbPool.write` per row. One insert per row is simple code. Under load, a flush of 100 entries is 100 transactions, running concurrently, in no fixed order. A failed insert is printed and lost. The repository has `appendBatch`, but it loops over single inserts, and nothing calls it.

The database is opened as a GRDB `DatabasePool`, which uses WAL mode. That lets the list read while the capture writes.

**Recommended.** One serial writer, for example an actor, that owns all inserts. A sketch:

```swift
actor LogWriter {
    func write(_ batch: [LogEntry]) async throws -> [Int64] {
        try await dbPool.write { db in
            try batch.map { entry in
                var row = entry
                try row.insert(db)       // list columns
                try body(for: row).insert(db)
                return row.id!
            }
        }
    }
}
```

Each flush becomes one transaction, written in arrival order. After it commits, the writer publishes the new ids to the UI as one event, so the list updates once per batch instead of once per row.

The trade-off is failure handling: one bad row fails the whole batch. I'd retry that batch row by row and count the failures where the user can see them.

## 8. Retention and file growth

**Today.** Nothing ages out, so nothing is deleted unless you ask. You can clear the whole log, and the app asks first. That's a reasonable default for a first version. `GRDBManager` has `deleteOldLogs(before:)`, but nothing calls it. The file grows for as long as you capture.

**Recommended.** Make retention a setting, with two limits: keep at most N days, and keep at most N megabytes. Apply them in the background:

- Delete in small batches by id range, so a cleanup never holds the write lock for long.
- With bodies in their own table, you can keep the metadata longer and drop old bodies sooner. You keep the history of what was called, and the payloads expire.
- Deleted pages stay in the file until you reclaim them. `PRAGMA auto_vacuum = INCREMENTAL` lets you give space back a little at a time. It has to be set before the tables are created, or followed by a full `VACUUM`.

Retention deletes data the user might want later, so the defaults should be generous and the setting easy to find.

## 9. Migrations

Today the migrator wipes the database when the schema changes, in every build. The [architecture post](/systems/snifleaf-architecture-design-decisions) covers why I'd turn that off. It matters here because most recommendations above are schema changes, and with the wipe flag on, such a change would delete the user's log. So that flag has to go first.

## 10. Today and recommended, side by side

| Area | Today | Recommended |
| :--- | :--- | :--- |
| Schema | One table with bodies | List table plus `log_bodies` |
| List query | `SELECT *` | List columns only, body by id |
| Indexes | Ten, one per column plus timestamp | One per UI sort, ending in `id`, plus host and time |
| Collation | NOCASE sorts over binary indexes | Normalized host and method, NOCASE index on path |
| Paging | OFFSET with offset bookkeeping | Keyset on sort value and id |
| Count | On every page | Once per filter change |
| Writes | One transaction per row, concurrent | One serial writer, one transaction per batch |
| Retention | None, Clear All only | Age and size limits, bodies expire first |
| Migrations | Wipe on schema change | Append-only migrations, wipe only in Debug |

In dependency order: turn off the wipe flag, add the serial writer, then split out the bodies table. The rest gets simpler once those three are in.
