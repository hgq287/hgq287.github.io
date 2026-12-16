---
slug: "measuring-sqlite-in-swiftui-log-viewer"
title: "SQLite in a SwiftUI log viewer: indexes, paging, and the queries behind SnifLeaf"
date: "2026-12-12"
excerpt: "A log viewer is mostly a database problem. Looking at SnifLeaf's SQLite schema and query plans shows why the default sort is cheap, why sorting by host can't use its index, and where OFFSET paging and SELECT * do more work as the log grows."
tags:
  - SnifLeaf
  - SQLite
  - GRDB
  - SwiftUI
  - Performance
---

A log viewer looks simple: a table of rows that you can sort, search, filter, and scroll through. Under that table is a database doing most of the work. How it does that work decides whether the list feels instant or slow as the log grows.

This post looks at the SQLite layer behind SnifLeaf, an open-source native macOS HTTP inspector written in SwiftUI. I read the schema and the queries the app builds with GRDB, and ran `EXPLAIN QUERY PLAN` on them to see how SQLite runs each one. The goal is a set of lessons you can apply to any paged list backed by SQLite.

**Scope.** This post covers the SQLite layer only: schema, indexes, query shapes, and paging. It doesn't measure the UI or the capture path. For the app as a whole, see [Inside SnifLeaf: the architecture and design decisions](/systems/snifleaf-architecture-design-decisions).

## Contents

1. [The access pattern](#1-the-access-pattern)
2. [The schema and its indexes](#2-the-schema-and-its-indexes)
3. [How I read the plans](#3-how-i-read-the-plans)
4. [Lesson 1: an index must match the collation](#4-lesson-1-an-index-must-match-the-collation)
5. [Lesson 2: OFFSET vs keyset pagination](#5-lesson-2-offset-vs-keyset-pagination)
6. [Lesson 3: wide rows and temporary sorts](#6-lesson-3-wide-rows-and-temporary-sorts)
7. [Lesson 4: substring search and the cost of counting](#7-lesson-4-substring-search-and-the-cost-of-counting)
8. [Lesson 5: aggregates, filters, and covering indexes](#8-lesson-5-aggregates-filters-and-covering-indexes)
9. [Lesson 6: one transaction per row](#9-lesson-6-one-transaction-per-row)
10. [Lesson 7: plan for file size](#10-lesson-7-plan-for-file-size)
11. [Checklist](#11-checklist)

## 1. The access pattern

A log viewer has a few access patterns that repeat:

- **A paged, sortable list.** The user sees the newest rows first, or sorts by host, method, status, latency, or size, and loads more as they scroll.
- **Search.** A substring match across a few columns.
- **Filters.** Chips for method and status class, and a host picked from a sidebar.
- **Summaries.** A status bar with counts by status class and the average latency, and a list of the hosts with the most requests.
- **A steady stream of inserts.** New rows arrive while the user reads.

The rows are wide. A captured request stores headers and bodies, so one row can be several kilobytes. List queries read these rows, so row width affects sorting and paging.

## 2. The schema and its indexes

SnifLeaf stores everything in one table, `log_entries`, through GRDB:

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

It adds a unique index on `(timestamp DESC, id DESC)` for the default order. It also adds one index each on url, host, path, method, statusCode, latency, queryParams, requestSize, and responseSize. Most of these columns are used for sorting, search, or filters. `queryParams` is the exception: no list query uses that index today.

A page is loaded like this, with GRDB building the SQL:

```swift
let query = applyLogFilters(
    to: LogEntry.all().order(orderings(for: sort)),
    searchText: searchText, host: host, filter: filter
)
return try query.limit(limit, offset: offset).fetchAll(db)
```

The Live Logs list uses 50 rows per page. The sort column comes from a `LogSortKey` enum, and the text columns host, method, and path are compared with `COLLATE NOCASE`. The row id is always the last sort term, so rows with equal values keep a stable order between pages.

## 3. How I read the plans

I made a copy of a database created by the app, so the real file was never opened for writing. The copy has the app's table and all of its indexes. I added synthetic rows until it held 50,158, then ran `EXPLAIN QUERY PLAN` with the macOS `sqlite3` tool (SQLite 3.51.0) for each query shape the app builds.

A plan tells you how SQLite finds and orders rows. It doesn't tell you how long that takes. So this post talks about what each plan does, not about timings. To know the real cost on your data, measure it at the sizes you expect.

| Query | EXPLAIN QUERY PLAN |
| :--- | :--- |
| Default sort, with OFFSET | `SCAN log_entries USING INDEX idx_logEntries_timestamp_id` |
| Default sort, keyset | `SEARCH log_entries USING INDEX idx_logEntries_timestamp_id (timestamp<?)` |
| Host, method, or path sort (`NOCASE`) | `SCAN log_entries` and `USE TEMP B-TREE FOR ORDER BY` |
| Host sort, with a `NOCASE` index added | `SCAN log_entries USING INDEX bench_host_nocase` |
| Search, first page | `SCAN log_entries USING INDEX idx_logEntries_timestamp_id` |
| Search, count | `SCAN log_entries` |
| Filter chips, first page | `MULTI-INDEX OR` on `idx_log_entries_statusCode` and `USE TEMP B-TREE FOR ORDER BY` |
| Status bar summary | `SCAN log_entries` |
| Top hosts | `SCAN log_entries USING COVERING INDEX idx_log_entries_host` and `USE TEMP B-TREE FOR ORDER BY` |

## 4. Lesson 1: an index must match the collation

The default sort can use `idx_logEntries_timestamp_id`. SQLite walks that index in the order the query asks for, including the id tiebreaker, and stops after one page.

The host sort behaves differently. The query is:

```sql
SELECT * FROM log_entries
ORDER BY host COLLATE NOCASE ASC, id ASC
LIMIT 50 OFFSET ?;
```

There is an index on `host`, but it was created with the default binary collation:

```sql
CREATE INDEX idx_log_entries_host ON log_entries (host);
```

A binary index orders "Zebra" before "apple", because upper case letters come first in ASCII. A `NOCASE` sort orders "apple" before "Zebra". The orders differ, so SQLite can't walk the binary index to answer a `NOCASE` sort. The plan shows it: `SCAN log_entries` and `USE TEMP B-TREE FOR ORDER BY`. SQLite reads every row and sorts them in a temporary structure. The method and path sorts have the same mismatch.

The right index for this sort uses the same collation as the query, and includes the tiebreaker:

```sql
CREATE INDEX bench_host_nocase
ON log_entries (host COLLATE NOCASE, id);
```

With that index added to the copy, the plan becomes `SCAN log_entries USING INDEX bench_host_nocase`, with no temporary B-tree.

When you add an index for a sort, check that its collation matches the `ORDER BY`. Then confirm with `EXPLAIN QUERY PLAN`: if you see `USE TEMP B-TREE FOR ORDER BY`, the index is not serving the sort.

## 5. Lesson 2: OFFSET vs keyset pagination

OFFSET paging asks SQLite to skip rows:

```sql
SELECT * FROM log_entries
ORDER BY timestamp DESC, id DESC
LIMIT 50 OFFSET 45000;
```

With the default sort, SQLite walks the index past the skipped entries before it returns 50. The work grows with the offset. SnifLeaf pages this way today, tracking how many rows it has loaded.

With keyset pagination, you remember the last row of the previous page and ask for the rows after it:

```sql
SELECT * FROM log_entries
WHERE (timestamp, id) < (?, ?)
ORDER BY timestamp DESC, id DESC
LIMIT 50;
```

The plan is a `SEARCH` that jumps straight to the right place in the index.

```swift
// OFFSET: page number decides the start
query.limit(50, offset: page * 50)
// Keyset: the last row of the previous page decides the start
LogEntry
    .filter(sql: "(timestamp, id) < (?, ?)", arguments: [lastTimestamp, lastID])
    .order(Column("timestamp").desc, Column("id").desc)
    .limit(50)
```

Keyset has a second benefit for a live list. When new rows are inserted at the top while the user scrolls, every row moves down. With OFFSET, the next page starts one row too early and can repeat a row. SnifLeaf handles that by skipping ids it already shows. With keyset, the next page starts after a specific row, so inserts above don't shift it.

The trade-off is that keyset can't jump to an arbitrary page number, and it needs the sort key of the last row. For infinite scrolling, that is rarely a problem.

## 6. Lesson 3: wide rows and temporary sorts

The host sort uses `SELECT *`, so it reads full rows, including headers and bodies. When SQLite builds a temporary B-tree to sort, wide rows may make that sort heavier. I didn't measure this, so treat it as a reason to test, not a result.

Selecting only the columns a list row needs doesn't remove the sort. It may make the sort lighter, but I didn't measure that either:

```sql
SELECT id, timestamp, method, url, host, path, queryParams,
       requestSize, responseSize, statusCode, latency, traffic_category
FROM log_entries
ORDER BY host COLLATE NOCASE ASC, id ASC
LIMIT 50 OFFSET ?;
```

```swift
// Load only what the list shows. Fetch bodies when the detail view opens.
let rows = try LogEntry
    .select(listColumns)
    .order(Column("host").collating(.nocase), Column("id"))
    .limit(50, offset: offset)
    .fetchAll(db)
```

There are two ways to keep bodies out of list queries. One is to select only list columns, as above. The other is to store bodies in a separate table, keyed by the log id, and load them only for the detail view. Either way, list queries stay small. Fixing the collation, as in lesson 1, removes the temporary sort entirely, which is the better fix when it applies.

## 7. Lesson 4: substring search and the cost of counting

Search matches a substring in four columns:

```sql
SELECT * FROM log_entries
WHERE (url LIKE ? OR host LIKE ? OR method LIKE ? OR statusCode LIKE ?)
ORDER BY timestamp DESC, id DESC
LIMIT 50 OFFSET 0;
```

A leading `%` means no index can help with the match itself. Still, the first page can be quick. The plan walks the timestamp index from newest to oldest, so SQLite can stop as soon as it has 50 matches. With a common term, that happens early. With a rare term, SQLite may walk most of the index before it finds 50 matches, or before it learns there are none.

The count can't stop early, because it must look at every row:

```sql
SELECT COUNT(*) FROM log_entries
WHERE (url LIKE ? OR host LIKE ? OR method LIKE ? OR statusCode LIKE ?);
```

The plan is `SCAN log_entries`.

For a list UI, the lesson is to treat the count as optional. Show "50+" or load the count in the background, and don't block the first page on it. Full-text search with FTS5 is the usual next step when substring search on large tables becomes common.

## 8. Lesson 5: aggregates, filters, and covering indexes

The status bar summary computes totals in one query:

```sql
SELECT
    COUNT(*) AS total,
    COALESCE(SUM(statusCode BETWEEN 200 AND 299), 0) AS success,
    COALESCE(SUM(statusCode BETWEEN 300 AND 399), 0) AS redirect,
    COALESCE(SUM(statusCode BETWEEN 400 AND 499), 0) AS clientError,
    COALESCE(SUM(statusCode BETWEEN 500 AND 599), 0) AS serverError,
    COALESCE(AVG(latency), 0) AS averageLatency
FROM log_entries;
```

The plan is `SCAN log_entries`. It reads every row, but it doesn't load bodies into Swift, and the work grows with the table. If a summary refreshes often, one option is to refresh it less often.

The top hosts query groups by host:

```sql
SELECT host, COUNT(*) AS count
FROM log_entries
WHERE host IS NOT NULL AND host != ''
GROUP BY host
ORDER BY count DESC, host ASC
LIMIT ?;
```

Its plan uses a covering index: `SCAN log_entries USING COVERING INDEX idx_log_entries_host`. SQLite reads only the index, not the table rows with their bodies. A covering index is a good fit for aggregates over one or two small columns.

The filter chips combine method and status conditions:

```sql
SELECT * FROM log_entries
WHERE (UPPER("method") IN (?, ?))
  AND (("statusCode" >= ? AND "statusCode" < ?)
    OR ("statusCode" >= ? AND "statusCode" < ?))
ORDER BY timestamp DESC, id DESC
LIMIT 50 OFFSET 0;
```

SQLite uses the statusCode index to find rows in the 4xx and 5xx ranges, then sorts them by time in a temporary B-tree. For very large tables, an index that combines the filter column with the sort order, such as `(statusCode, timestamp DESC, id DESC)`, is worth testing.

## 9. Lesson 6: one transaction per row

Each write in its own transaction has to make the change durable on its own. Doing that once per row is more work than doing it once per batch.

In SnifLeaf, `LogProcessor` stores each entry through `CategorizeAndStoreLogUseCase`, which calls `append`. That ends in `insertLogEntryAsync`, which runs one `dbPool.write` per row. The repository also has `appendBatch`, but it loops and calls `append` for each log, and nothing in the app calls it. So the buffer in `MitmProcessManager` groups entries for handoff, but each row is still its own transaction.

```swift
// One transaction per row
for log in batch {
    try await dbPool.write { db in try log.insert(db) }
}

// One transaction for the whole batch
try await dbPool.write { db in
    for log in batch { try log.insert(db) }
}
```

For a log viewer that already buffers incoming records, the buffer is a natural batch. Writing each flush as one transaction uses that buffer well.

## 10. Lesson 7: plan for file size

Rows with headers and bodies take space, and indexes add more. As the log grows, the file grows with it.

For a log viewer, file size is also a design question. Options include a retention rule that deletes rows older than a chosen age, a size cap, storing bodies separately so they can be removed on their own, and compressing large bodies. SnifLeaf's data layer has `deleteOldLogs(before:)`, which deletes rows older than a date, but nothing calls it yet. It's the kind of hook a retention setting needs.

## 11. Checklist

- Run `EXPLAIN QUERY PLAN` on every list query, with sorting and filters applied.
- If you see `USE TEMP B-TREE FOR ORDER BY`, check whether an index can serve the sort.
- Match the index collation to the `ORDER BY` collation. A `NOCASE` sort needs a `NOCASE` index.
- Include the tiebreaker column, such as `id`, in the index used for paging.
- Consider keyset pagination for long lists, especially when new rows arrive at the top.
- Keep large columns, such as bodies, out of list queries. Select list columns only, or store bodies in a separate table.
- Treat `COUNT(*)` with substring search as optional, and don't block the first page on it.
- Use covering indexes for aggregates over small columns.
- Write buffered records in one transaction per batch.
- Plan for file size: retention, caps, or separate body storage.
- Measure at realistic sizes. A plan tells you how a query runs, not how long it takes.

None of the changes above is measured yet at real sizes. If you try them, check the plan first, then time the query on data the size you expect.
