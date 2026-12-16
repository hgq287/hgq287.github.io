---
slug: "snifleaf-verifying-real-capture-lessons"
title: "Verifying real capture in SnifLeaf: what three HTTP requests showed"
date: "2026-12-12"
excerpt: "I ran mitmdump with SnifLeaf's addon by hand and sent three plain HTTP requests through it with curl. The JSON lines decoded cleanly, and reading the code next to the output turned up a few quiet ways a log can lose or change data."
tags:
  - SnifLeaf
  - macOS
  - mitmproxy
  - Testing
  - Debugging
series: snifleaf
seriesOrder: 4
---

[SnifLeaf](https://github.com/hgq287/SnifLeaf) is a free and open-source macOS app that captures HTTP and HTTPS traffic with mitmproxy and shows it in a native SwiftUI window.

In the [previous post](/systems/snifleaf-capture-pipeline-mitmproxy-json-lines-swiftui) I walked through how SnifLeaf moves captured traffic from mitmproxy to SwiftUI as JSON lines. The next question was simple: does that path work with real traffic, and does the output match what the Swift decoder expects?

This post is about how I checked that, what worked, and what I learned by comparing the real output with the code.

## Contents

1. [The setup](#1-the-setup)
2. [What worked](#2-what-worked)
3. [Lesson 1: test the producer outside the app](#3-lesson-1-test-the-producer-outside-the-app)
4. [Lesson 2: a clean decode doesn't mean correct data](#4-lesson-2-a-clean-decode-doesnt-mean-correct-data)
5. [Lesson 3: silent failures hide problems](#5-lesson-3-silent-failures-hide-problems)
6. [Lesson 4: missing rows are harder to notice than wrong rows](#6-lesson-4-missing-rows-are-harder-to-notice-than-wrong-rows)
7. [Lesson 5: small losses of detail add up](#7-lesson-5-small-losses-of-detail-add-up)
8. [Findings at a glance](#8-findings-at-a-glance)
9. [Checklist](#9-checklist)

## 1. The setup

I wanted to test the capture path without the app in the way. So I ran `mitmdump` by hand with the addon, using a temporary mitmproxy config folder, and sent requests through it with `curl -x`:

```bash
curl -x http://127.0.0.1:8080 http://example.com/
```

The rules for this check were strict on purpose: no system proxy changes, no certificate install or trust, no app launch, and no writes to the app's database. That keeps the test about the pipeline itself, and it also means it only covers plain HTTP for now. HTTPS needs the mitmproxy CA to be trusted, which is a separate step.

The three requests were:

- `GET http://example.com/`, which returns HTML
- `GET http://httpbin.org/get?foo=bar&x=1`, which returns JSON and has a query string
- `POST http://httpbin.org/post` with a small JSON body

## 2. What worked

All three flows produced one JSON line each. I decoded each line with the same `SnifLeafDomain.LogEntry` decoder the app uses, with `secondsSince1970` for dates. All three decoded without errors, and all 16 fields were present.

The fields looked right for these requests. The method, URL, host, path, and status code matched what `curl` sent and received. The query string came through as a JSON object string. The POST body was kept as sent, and the response bodies were readable text.

So the basic contract between the Python addon and the Swift decoder holds.

## 3. Lesson 1: test the producer outside the app

Running `mitmdump` on its own was the most useful part of the check. The output is plain text, so you can see exactly what the app would receive, save a sample, and decode it with the real model.

If you only test through the UI, a missing or changed row can have many causes: the proxy, the addon, the decoder, the database, or the list view. Testing the producer first removes most of them.

It also makes it easy to keep the real environment untouched. A temporary config folder means mitmproxy creates its files there instead of in its default folder.

## 4. Lesson 2: a clean decode doesn't mean correct data

The body fields are where decoding can succeed and still give the wrong result. The addon sends a body as UTF-8 text when it can, and as base64 only when the bytes aren't valid UTF-8. The Swift side does the reverse:

```swift
responseBodyContent = Data(base64Encoded: bodyString) ?? bodyString.data(using: .utf8)
```

It tries base64 first. Most text bodies fail that check and fall back to UTF-8, so they come out fine. But a plain text body made only of base64 characters, with a length that is a multiple of 4, is valid base64. For that body, `Data(base64Encoded:)` succeeds and returns different bytes, and the text shown in the inspector is garbled.

The three test requests didn't hit this case, and decoding still reported success. That's the point: a successful decode only tells you the shape was right, not that the content survived.

## 5. Lesson 3: silent failures hide problems

In `handleIncomingLine`, a line that fails to decode is caught and ignored:

```swift
} catch {
    // Ignore non-JSON output from mitmdump
}
```

This makes sense for mitmdump's normal log lines, which share the same pipe. But the addon also writes its own errors to stderr, and stderr goes to that pipe too. If the addon fails on a flow, the error line is skipped the same way, with nothing recorded. A flow that breaks inside the addon just never shows up.

A small counter, or a log of lines that start like JSON but fail to decode, would make this visible.

## 6. Lesson 4: missing rows are harder to notice than wrong rows

Some flows are never printed at all:

- **Failed flows.** The addon only uses the `response` hook, and only writes a line when `flow.response` exists. A request that fails to connect, or ends without a response, produces no line. Those are often the requests you most want to inspect.
- **Static content.** The addon skips responses whose `Content-Type` contains image, font, javascript, css, video, audio, zip, octet-stream, or `application/pdf`. That keeps the log focused on API traffic, but the skip is silent, so a missing asset request looks the same as a request that was never made.

For both cases, the user can't tell "nothing happened" from "something happened and was dropped".

## 7. Lesson 5: small losses of detail add up

A few smaller details change or drop data without any error:

| Where | What happens |
| :--- | :--- |
| Large bodies | A body over 100 KB is replaced with a note like `[Content Truncated: ... bytes]`, so the real content isn't stored |
| Timestamps | The addon writes `int(flow.request.timestamp_start)`, so the time keeps whole seconds only |
| Repeated query keys | `parse_qs` keeps a list of values per key, but the addon keeps only `v[0]`, so `?tag=a&tag=b` keeps just `a` |

None of these break decoding. They only matter when you rely on the stored value, for example to order requests that happened within the same second, or to inspect a filter that repeats a query key.

## 8. Findings at a glance

| Finding | Visible in the UI? | Where it comes from |
| :--- | :--- | :--- |
| Text that looks like base64 can be decoded as base64 | Body looks garbled | `LogEntry.init(from:)` tries base64 first |
| Decode errors are swallowed | No | Empty `catch` in `handleIncomingLine` |
| Failed flows are never emitted | No | Addon only handles flows with a response |
| Static content types are dropped | No | Addon filter on `Content-Type` |
| Bodies over 100 KB are truncated | Yes, as a note | Addon size check |
| Timestamps keep whole seconds only | Partly | `int(...)` in the addon |
| Repeated query keys keep the first value | No | `v[0]` in the addon |

## 9. Checklist

For verifying a capture pipeline like this one:

1. Run the producer by hand and save a sample of its output.
2. Decode the sample with the same model and decoder the app uses.
3. Check the content of each field, not only that decoding succeeded.
4. Send edge cases on purpose: base64-like text, binary bodies, large bodies, repeated query keys, and requests that fail.
5. Look for places where errors or skipped flows leave no trace.
6. Keep the test isolated: a temporary config folder, no system proxy changes, and no writes to real data.

The happy path works: plain HTTP flows go from `curl` through mitmdump and the addon, and decode into `LogEntry` with every field. The work left is mostly about honesty in the log, making sure dropped, failed, or changed data can be seen instead of quietly disappearing.
