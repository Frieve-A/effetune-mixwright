# Host-supplied lyrics

Any host embedding EffeTune Mixwright can supply the lyrics of the currently
playing media to Visualizer Lyrics items. This optional extension is independent
of the host name and audio processing, and it complements
[Host-supplied Now Playing metadata](host-now-playing.md). Hosts that do not
send lyrics retain the existing empty Lyrics display.

## Message contract

Delivery is identical to Now Playing. After initializing the plug-in, query
`Steinberg::Vst::IConnectionPoint` from either its `IComponent` or
`IEditController` and call `notify` on the UI thread. No extra `connect`
handshake or outgoing-message receiver is required. Do not send from the audio
callback.

Set the `IMessage` ID to **`EffeTune.NowPlayingLyrics`**. This ID identifies
version 1 of this contract; a breaking change will use a different ID. The
attributes are:

| Attribute | VST3 type | Meaning and limit |
| --- | --- | --- |
| `lyrics` | `setBinary` | Lyrics as UTF-8 bytes without a terminator, up to 3 MiB (3,145,728 bytes). No C0 control characters other than TAB, LF, and CR |
| `format` | `setString` | `text`, `lrc`, or `json`; required when `lyrics` is nonempty |
| `timeOffset` | `setFloat` | Seconds subtracted from the transport time before lyrics lookup; optional, default 0, must be finite |
| `duration` | `setFloat` | Media duration in seconds; optional, default 0 (unknown), must be finite and not negative |

The lyrics payload is UTF-8 sent with `setBinary`. Now Playing strings remain
UTF-16 sent with `setString`; do not copy one pattern for the other. `format`
is a short `setString` value like the Now Playing strings.

One leading UTF-8 byte order mark (U+FEFF) is tolerated for every format and
stripped; it counts toward the size limit. No further U+FEFF is removed.

### Payload formats

- `text`: unsynced plain text, taken literally. Each line break (`\r\n`, `\n`,
  or `\r`) starts a new line; blank lines and bracketed lines such as
  `[Chorus: Artist]` are preserved and never interpreted as LRC tags.
- `lrc`: an LRC document verbatim, including enhanced word tags and
  `[offset:+/-ms]`. The host performs any file-encoding detection and passes
  the decoded text as UTF-8. Only timed lines are shown in a document that has
  time tags; a document without any is shown as unsynced text. Japanese ruby
  readings follow the base text, for example `漢字(かんじ)`, `漢字[かんじ]`, or
  `漢字《kanji》`. Each base is a contiguous run of Han and katakana characters
  that includes a Han character. Parentheses and square brackets require a
  kana reading. For bases longer than two Unicode code points, parentheses
  mark a reading only if it contains just hiragana and optional long vowel
  marks (`ー`). Use square brackets for katakana readings on longer bases,
  for example `図書館[トショカン]`. `《…》` also accepts Latin readings. Readings are limited to
  32 UTF-16 code units. In enhanced LRC, keep each base and its reading within
  the same timed word.
- `json`: the normalized pre-synced form. Map any other lyrics format (TTML,
  SRT, VTT, KRC, QRC, ID3 SYLT, karaoke data, MIDI lyrics) into it host-side:

  ```json
  {
    "synced": true,
    "lines": [
      { "time": 12.5, "text": "漢字を読む",
        "words": [ { "time": 12.5, "text": "漢字を" },
                   { "time": 13.1, "text": "読む" } ],
        "ruby": [ { "start": 0, "end": 2, "text": "かんじ" } ] }
    ]
  }
  ```

  Times are seconds from the start of the media. Timed display requires
  `"synced": true`; with any other value, or without the member, the lines are
  shown as unsynced text in source order and `time` and `words` are ignored.
  `words` is optional per line. When present, the word texts must concatenate to
  exactly the line text, spaces included, because word highlighting is measured
  in characters of the line. Optional per-line `ruby` arrays work with both
  synced and unsynced lyrics. Each span has `start` (inclusive) and `end`
  (exclusive) offsets in UTF-16 code units into the line's `text`, and a `text`
  field containing the reading. With `"synced": true`, lines and words without a
  finite `time` are dropped and lines and words are sorted by time, so they need
  not arrive sorted. Unknown members are ignored. The Visualizer limits the
  displayed lyrics to 2048 lines, 32768 characters in total (line texts plus
  word texts), 4096 characters per line, 2048 words, and 2048 ruby spans,
  keeping the earliest entries.

Ruby appears above the base text by default. To hide it, turn off **Readings**
in the Visualizer editor settings for the Lyrics item. The setting is saved
with the layout.

The plug-in validates the transport only: `notify` does not parse the payload
for any format. Malformed JSON, or content that normalizes to nothing, shows no
lyrics. LRC is parsed leniently and never rejected: when at least one line has a
valid time tag, only the lines with a valid time tag are shown and all other
lines are dropped; when no line has one, the nonblank lines are shown as
unsynced text, except lines that begin with a tag of the form `[name:value]`
(for example `[ar:Artist]` or `[Chorus: Artist]`), which are treated as metadata
and not shown. Successful notification does not certify that the lyrics display
as intended.

### Semantics and results

Every message replaces the complete snapshot. An empty or absent `lyrics`, or an
empty or absent attribute list, clears the lyrics. Send a fresh message on each
media change and resend after each new plug-in initialization. Fields outside
this contract are ignored. Unknown message IDs retain the SDK's normal handling
and cannot change the snapshot.

`notify` returns `kResultOk` on acceptance. It returns `kInvalidArgument`, and
the previous snapshot is retained in full, for:

- a null message or missing message ID;
- `lyrics` sent with a type other than `setBinary`, or larger than 3,145,728
  bytes;
- `lyrics` that is not well-formed UTF-8;
- `lyrics` containing a C0 control character other than TAB (U+0009), LF
  (U+000A), or CR (U+000D), for example NUL or BEL;
- nonempty `lyrics` without a recognized `format`, or `format` of a wrong type;
- `timeOffset` or `duration` of a type other than `setFloat`;
- a non-finite `timeOffset` or `duration`, or a negative `duration`.

Check the result before considering the update delivered. The plug-in copies
accepted data before `notify` returns, so the host can release the message
immediately afterward. Lyrics are private to the plug-in instance, survive
closing and reopening the editor and pipeline state reloads, and are cleared by
an explicit empty message or plug-in termination. They are not saved in VST
state, presets, or pipeline history. Lyrics and Now Playing metadata are
independent snapshots: sending or clearing one does not change the other. No
editor needs to be open when the host sends an update.

## Timing

Lyrics are positioned from the host's transport time (`ProcessContext` project
time) and the plug-in's own processing latency. The plug-in has no clock of its
own.

- A media-player host that embeds the plug-in must publish the media position
  as project time for synced lyrics to follow playback. This is the same
  requirement as for Counter items.
- In a DAW, project time is the clock. Use `timeOffset` to align lyrics to
  media that does not start at project zero. Loops and seeks follow the
  transport.
- The lookup time is the audible position minus `timeOffset`. The audible
  position is the transport time moved back by the plug-in's reported latency
  (converted at the host sample rate) and never goes below zero. Visualizer
  Counters show the same latency-compensated position.
- Host device and output latency are unknown to the plug-in. Fold them into
  `timeOffset` (a positive value shows lyrics later).
- While the transport is paused, synced lyrics stay visible at the frozen
  position.
- `duration` paces unsynced lyrics and fades the item out at the end of the
  media. It requires a transport clock; without one it is ignored.
- A host that provides no process context time has no clock. Synced lyrics are
  hidden in the playback view (the editor shows their lines statically), and
  unsynced lyrics are shown as a static list from the first line.
- A DAW session without alignment renders synced lyrics against project time,
  and unsynced lyrics follow project time for their fade-in and `duration`
  pacing.

## Host-side C++ example

This example mirrors the Now Playing example: it uses the SDK's
message-allocation helper and reference-counted pointers. `pluginComponent` is
the initialized component and `host` implements `IHostApplication`. The
`lyrics` bytes and `format` string remain valid through the call.

```cpp
#include "pluginterfaces/vst/ivstcomponent.h"
#include "pluginterfaces/vst/ivsthostapplication.h"

Steinberg::tresult sendNowPlayingLyrics(
    Steinberg::Vst::IComponent* pluginComponent,
    Steinberg::Vst::IHostApplication* host,
    const void* lyrics, Steinberg::uint32 lyricsBytes,  // UTF-8, no terminator
    const Steinberg::Vst::TChar* format,                // u"text", u"lrc", or u"json"
    double timeOffsetSeconds, double durationSeconds)
{
    using namespace Steinberg;
    using namespace Steinberg::Vst;
    if (!pluginComponent || !host)
        return kInvalidArgument;
    FUnknownPtr<IConnectionPoint> receiver(pluginComponent);
    if (!receiver)
        return kNoInterface;
    auto message = owned(allocateMessage(host));
    if (!message)
        return kOutOfMemory;
    message->setMessageID("EffeTune.NowPlayingLyrics");
    auto* attributes = message->getAttributes();
    if (!attributes)
        return kInvalidArgument;
    if (lyricsBytes != 0) {
        if (!lyrics || !format ||
            attributes->setString("format", format) != kResultOk ||
            attributes->setBinary("lyrics", lyrics, lyricsBytes) != kResultOk ||
            attributes->setFloat("timeOffset", timeOffsetSeconds) != kResultOk ||
            attributes->setFloat("duration", durationSeconds) != kResultOk)
            return kInvalidArgument;
    }
    return receiver->notify(message);
}
```

Pass zero lyrics bytes to clear the lyrics.

## Native/WebView delivery

The plug-in caches the latest accepted snapshot and exposes it through the
existing `host/getInfo` startup and `telemetry/read` polling routes. Responses
always include `lyricsRevision`, and include `lyrics` only when the request
carried `lyricsRevision` and it differs from the current revision. A request
without the field receives the revision only. An empty snapshot is `null`;
otherwise it contains `text`, `format`, `timeOffset`, and `duration`. Reading a
snapshot does not consume it, so new editors can replay the cached value. The
`nowPlayingRevision` and `nowPlaying` fields follow the same rule.

These JSON fields belong to the internal UI bridge. Hosts only implement the
VST3 message contract above.

VST3 API references: [IConnectionPoint](https://steinbergmedia.github.io/vst3_doc/vstinterfaces/classSteinberg_1_1Vst_1_1IConnectionPoint.html),
[IAttributeList](https://steinbergmedia.github.io/vst3_doc/vstinterfaces/classSteinberg_1_1Vst_1_1IAttributeList.html).
