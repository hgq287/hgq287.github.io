---
slug: "snifleaf-capture-pipeline-mitmproxy-json-lines-swiftui"
title: "Inside SnifLeaf's capture pipeline: from mitmproxy to SwiftUI over JSON lines"
date: "2026-12-08"
excerpt: "SnifLeaf doesn't write its own proxy. It runs mitmdump with a small Python addon, reads one JSON line per flow from stdout, and turns each line into a LogEntry. Here's how that path works, field by field."
tags:
  - SnifLeaf
  - macOS
  - SwiftUI
  - mitmproxy
  - Architecture
series: snifleaf
seriesOrder: 2
---

[SnifLeaf](https://github.com/hgq287/SnifLeaf) is a free and open-source macOS app that captures HTTP and HTTPS traffic with mitmproxy and shows it in a native SwiftUI window.

SnifLeaf doesn't implement a proxy itself. It starts `mitmdump`, the command line version of mitmproxy, as a child process, and lets mitmproxy do the hard part of speaking HTTP and TLS.

The interesting part is the boundary between the two. A Python addon inside mitmdump and a Swift app have to agree on a format, and they do it with the simplest thing that works: one JSON object per line on stdout.

This post walks through that path, from the mitmdump arguments to the row that ends up in SQLite.

## Contents

1. [The path in one table](#1-the-path-in-one-table)
2. [Starting mitmdump](#2-starting-mitmdump)
3. [The addon: one JSON line per flow](#3-the-addon-one-json-line-per-flow)
4. [Reading stdout line by line](#4-reading-stdout-line-by-line)
5. [Decoding into LogEntry](#5-decoding-into-logentry)
6. [Buffering and storing](#6-buffering-and-storing)
7. [Why JSON lines](#7-why-json-lines)
8. [Checklist](#8-checklist)

## 1. The path in one table

| Step | Where | What happens |
| :--- | :--- | :--- |
| Start | `MitmProcessManager.startProxy()` | Launches `mitmdump` with the addon, in regular mode on `127.0.0.1:8080` |
| Capture | mitmdump | Acts as an HTTP proxy for clients pointed at it |
| Convert | `snifleaf_inspector.py`, `response` hook | Builds a JSON object for each finished flow and prints it |
| Read | `MitmProcessManager.listenToStream` | Reads the process output line by line from a `Pipe` |
| Decode | `handleIncomingLine` | Decodes the line into a `LogEntry` and adds it to a buffer |
| Store | `LogProcessor` and `CategorizeAndStoreLogUseCase` | Sets the traffic category and writes the row to SQLite |
| Show | Repository `onLogInserted` | Tells the live log list that a new row arrived |

## 2. Starting mitmdump

`MitmProcessManager` lives in the `Shared` framework. When the proxy starts, it builds a `Process`:

```swift
newTask.executableURL = URL(fileURLWithPath: try resolveMitmdumpPath())

let scriptURL = Bundle.main.url(forResource: "snifleaf_inspector", withExtension: "py")

newTask.arguments = [
    "-s", scriptURL?.path ?? "",
    "--mode", "regular",
    "--listen-host", "127.0.0.1",
    "--listen-port", "8080",
    "--set", "block_global=false"
]

newTask.standardOutput = pipe
newTask.standardError = pipe
```

A few details matter here:

- `resolveMitmdumpPath()` looks for `mitmproxy.app/Contents/MacOS/mitmdump` inside the app bundle. If it isn't there, starting the proxy fails with "mitmdump missing".
- The addon script is also expected in the app bundle, as `snifleaf_inspector.py`.
- In `regular` mode, mitmdump is a plain HTTP proxy on localhost. Traffic only reaches it when a client is pointed at it.
- stdout and stderr go to the same pipe. That keeps the reading code simple, but it also means mitmdump's own log lines and the addon's error messages arrive mixed in with the JSON lines.

## 3. The addon: one JSON line per flow

The addon is short. It defines a `response` hook, which mitmproxy calls after a flow has a response:

```python
def response(flow: http.HTTPFlow):
    if flow.response:
        try:
            # Filter unnecessary requests
            #   - Skip static requests, e.g., images, fonts, CSS, and JS.
            content_type = flow.response.headers.get("Content-Type", "").lower()
            excluded_types = ["image", "font", "javascript", "css", "video", "audio", "zip", "octet-stream", "application/pdf"]
            if any(x in content_type for x in excluded_types):
                return
```

For each flow it keeps, it splits the URL into host, path, and query, turns headers into JSON strings, and picks a body. Bodies up to 100 KB are decoded as UTF-8. If that fails, the body is base64 encoded. Bigger bodies are replaced with a note:

```python
if len(response_content) <= 102400:
    response_body_content = response_content.decode('utf-8')
else:
    response_body_content = f"[Content Truncated: {len(response_content)} bytes]"
```

At the end it prints one line and flushes, so the app sees it right away:

```python
print(json.dumps(log_entry, ensure_ascii=False), flush=True)
```

If anything goes wrong while building the entry, the addon prints the error to stderr.

Here is one real line from a manual run, sending `curl` through the proxy to `http://httpbin.org/get?foo=bar&x=1`. The HTML and JSON bodies are shortened here for readability:

```json
{"id": null, "timestamp": 1797425843, "method": "GET", "url": "http://httpbin.org/get?foo=bar&x=1", "host": "httpbin.org", "path": "/get", "queryParams": "{\"foo\": \"bar\", \"x\": \"1\"}", "requestSize": 0, "responseSize": 245, "statusCode": 200, "latency": 0.524224042892456, "requestHeaders": "{\"Host\": \"httpbin.org\", \"User-Agent\": \"curl/8.7.1\", \"Accept\": \"*/*\", \"Proxy-Connection\": \"Keep-Alive\"}", "responseHeaders": "{...}", "requestBodyContent": null, "responseBodyContent": "{...}", "trafficCategory": "Unknown"}
```

Notice that `queryParams`, `requestHeaders`, and `responseHeaders` are JSON inside JSON. They're strings that hold a serialized object, not nested objects.

## 4. Reading stdout line by line

On the Swift side, the pipe is read as a stream of lines:

```swift
for try await line in handle.bytes.lines {
    await self.handleIncomingLine(line)
}
```

Each line goes through `handleIncomingLine`:

```swift
let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
guard !trimmed.isEmpty else { return }

self.latestMitmLog = String(trimmed.prefix(100))

guard let data = trimmed.data(using: .utf8) else { return }

do {
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .secondsSince1970
    let entry = try decoder.decode(LogEntry.self, from: data)
    logEntryBuffer.append(entry)
    if logEntryBuffer.count >= maxBufferCount {
        await flush()
    }
} catch {
    // Ignore non-JSON output from mitmdump
}
```

Every non-empty line, JSON or not, becomes the latest console line shown in the proxy control screen, cut to 100 characters. Then the code tries to decode it. A line that isn't a `LogEntry` is skipped. That's how mitmdump's normal log output stays out of the database.

## 5. Decoding into LogEntry

`LogEntry` is the domain entity in `SnifLeafDomain`. Its custom `init(from:)` maps the JSON keys one by one. These are the 16 fields:

| JSON key | Swift type | Notes |
| :--- | :--- | :--- |
| `id` | `Int64?` | Always `null` from the addon. SQLite assigns it on insert. |
| `timestamp` | `Date` | Unix seconds, read with `secondsSince1970` |
| `method` | `String` | For example `GET` or `POST` |
| `url` | `String` | The full URL |
| `host`, `path` | `String?` | Split from the URL by the addon |
| `queryParams` | `String?` | A JSON object stored as a string, or `null` |
| `requestSize`, `responseSize` | `Int` | Body sizes in bytes |
| `statusCode` | `Int` | The response status |
| `latency` | `Double` | Seconds, from request start to response end |
| `requestHeaders`, `responseHeaders` | `String?` | JSON objects stored as strings |
| `requestBodyContent`, `responseBodyContent` | `Data?` | Sent as text by the addon, stored as `Data` |
| `trafficCategory` | `TrafficCategory` | Always `"Unknown"` from the addon |

The body fields are the unusual ones. The addon sends a string, but the app stores `Data`:

```swift
if let bodyString = try container.decodeIfPresent(String.self, forKey: .responseBodyContent) {
    responseBodyContent = Data(base64Encoded: bodyString) ?? bodyString.data(using: .utf8)
} else {
    responseBodyContent = nil
}
```

The decoder tries base64 first, and falls back to treating the string as UTF-8 text.

## 6. Buffering and storing

Decoded entries don't go to the database one by one. They wait in a small buffer that is flushed when it holds 100 entries, or once a second by a timer:

```swift
private let flushInterval: TimeInterval = 1.0
private let maxBufferCount = 100
```

`flush()` hands the batch to `LogProcessor`, which passes each entry to `CategorizeAndStoreLogUseCase`. That use case sets `trafficCategory` from a short list of URL rules, then writes the row through the `LogEntryWriter` protocol. So the `"Unknown"` value from the addon is replaced before the row is stored.

After an insert, the repository calls its `onLogInserted` closure. `AppState` connects that closure to a Combine subject, and the live log list and status bar observe it. The UI updates when a row is stored, without polling the database.

## 7. Why JSON lines

A socket, XPC, or a shared file could carry the same data. JSON lines over stdout keep the contract very small:

- **Easy to test by hand.** You can run `mitmdump` with the addon in a terminal and read the output directly, without launching the app.
- **Easy to inspect.** Each line is one flow, and `jq` or any text tool can read it.
- **No extra protocol.** Line breaks separate records, and `JSONDecoder` does the rest.

The cost is that stdout is also where other output goes. Anything that isn't a valid `LogEntry` line is dropped, which is fine for normal mitmdump logs but means a broken record looks the same as a log message.

## 8. Checklist

If you build a similar bridge between a tool and a native app, these are worth checking:

1. The producer flushes every line, or output can be delayed by buffering.
2. stdout and stderr are handled on purpose. Know which one carries errors.
3. The JSON keys and types match the decoder exactly, including optional fields.
4. Nested data sent as a string, like headers here, is documented as such.
5. Lines that fail to decode are counted or logged somewhere, not only skipped.
6. The format can be tested outside the app, by running the producer alone.

The next post looks at what happened when I ran this pipeline by hand with real HTTP requests, and the small problems that showed up.
