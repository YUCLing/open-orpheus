# Logging

Open Orpheus writes logs with [pino](https://getpino.io/). The main process owns
the logger; preload scripts forward their records to it over IPC.

By default:

- level: `info`
- console: pretty output on a TTY, NDJSON otherwise
- file: `latest.ndjson` in the data directory's `logs` folder, rotated at startup
  and while running when it reaches the active-file size limit, then compressed
  to `.ndjson.gz` in the background
- rotated logs retained: 5 (and within a total on-disk byte budget)
- the main-process logger implementation lives under `src/main/logger/`; the
  public plugin module key remains `@main/logger`

Log directory:

- development: `data/logs/`
- packaged: `{userData}/logs/`

## Environment variables

Set these before launching the application.

| Variable                         | Values                                                       | Default  | Description                                              |
| -------------------------------- | ------------------------------------------------------------ | -------- | -------------------------------------------------------- |
| `OPEN_ORPHEUS_LOG_LEVEL`         | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent` | `info`   | Default level for every sink                             |
| `OPEN_ORPHEUS_LOG_LEVEL_CONSOLE` | same as above                                                | inherits | Console sink level; `silent` disables the console sink   |
| `OPEN_ORPHEUS_LOG_LEVEL_FILE`    | same as above                                                | inherits | File sink level; `silent` disables the file sink         |
| `OPEN_ORPHEUS_LOG_FORMAT`        | `auto`, `json`, `pretty`                                     | `auto`   | Console format. `auto` = pretty on a TTY, JSON otherwise |

Values are case-insensitive and trimmed. Invalid values fall back to the
default and emit a warning instead of failing startup.

`OPEN_ORPHEUS_FORCE_PRETTY` has been removed. Use
`OPEN_ORPHEUS_LOG_FORMAT=pretty` instead.

## Level precedence

`OPEN_ORPHEUS_LOG_LEVEL` is the default. The console/file variables override it,
even when they are more verbose:

```sh
OPEN_ORPHEUS_LOG_LEVEL=info \
OPEN_ORPHEUS_LOG_LEVEL_CONSOLE=info \
OPEN_ORPHEUS_LOG_LEVEL_FILE=debug \
open-orpheus
```

Pino filters at the logger level before the transports, so the logger's base
level becomes the most verbose active sink and each transport filters its own
records. The example above writes `debug` records to the file and `info` records
to the console.

A sink-specific level can also re-enable a globally silent sink:

```sh
OPEN_ORPHEUS_LOG_LEVEL=silent \
OPEN_ORPHEUS_LOG_LEVEL_FILE=debug \
open-orpheus
```

This writes only the file. Set `OPEN_ORPHEUS_LOG_LEVEL=silent` (or all three
levels) to disable logging completely.

Setting a sink to `silent` disables that sink. When the file sink is disabled,
startup rotation, runtime rotation, compression and retention are skipped for
that run; existing archives are left alone.

## Examples

Verbose console output while keeping the file at `info`:

```sh
OPEN_ORPHEUS_LOG_LEVEL=info \
OPEN_ORPHEUS_LOG_LEVEL_CONSOLE=debug \
open-orpheus
```

Trace everything into the rotating file, with no console output:

```sh
OPEN_ORPHEUS_LOG_LEVEL_FILE=trace \
OPEN_ORPHEUS_LOG_LEVEL_CONSOLE=silent \
open-orpheus
```

Force pretty console output when stdout is piped:

```sh
OPEN_ORPHEUS_LOG_FORMAT=pretty open-orpheus
```

Force NDJSON even on a terminal:

```sh
OPEN_ORPHEUS_LOG_FORMAT=json open-orpheus
```

Flatpak:

```sh
flatpak run \
  --env=OPEN_ORPHEUS_LOG_LEVEL=debug \
  io.github.yucling.open-orpheus
```

Windows PowerShell:

```powershell
$env:OPEN_ORPHEUS_LOG_LEVEL = "debug"
$env:OPEN_ORPHEUS_LOG_LEVEL_CONSOLE = "debug"
```

When launching from a desktop entry, the variables must be present in that
entry's environment (for example, prefix `Exec=` with `env ...`). Launching
from a terminal is the simplest way to test them.

## File rotation and size budgets

The file sink runs as a pino transport in the transport worker thread and owns
`latest.ndjson`. Its limits are source-code constants in
`src/main/logger/constants.ts`:

| Constant               | Default | Meaning                                                             |
| ---------------------- | ------- | ------------------------------------------------------------------- |
| `maxActiveBytes`       | 8 MiB   | rotate `latest.ndjson` once adding a record would exceed this; a    |
|                        |         | single record larger than this is dropped whole                     |
| `maxTotalBytes`        | 64 MiB  | hard budget across `latest.ndjson`, archives, `.rolling` and `.tmp` |
| `maxArchives`          | 5       | maximum number of closed logs kept                                  |
| `maxRecordBytes`       | 0       | optional additional per-record drop cap; `0` adds no extra cap      |
| `largeRecordWarnBytes` | 1 MiB   | records above this are counted and reported in the sink summary     |
| `summaryIntervalMs`    | 60 s    | how often pending large/dropped record counters are reported        |

A single record larger than `maxActiveBytes` is dropped whole (never truncated),
even when `maxRecordBytes` is `0`; `maxRecordBytes` can set a stricter cap.
Records that cannot fit inside `maxTotalBytes` are rejected before any rotation
or pruning, so one abnormal record cannot evict older logs. Dropped records are
reported, never silently lost: dropped/large records trigger one compact `"Log sink summary"`
record (with counts, sizes, and a bounded source preview such as `name` and
`module`) plus stderr warnings; preserved large records stay in their archive
for inspection.

When a run rotates, every archive it produces shares one filename timestamp
computed at startup (`<runStamp>.ndjson.gz`, then `<runStamp>-1.ndjson.gz`,
`<runStamp>-2...`). Every fresh NDJSON file starts with a minimal metadata line
(`{"kind":"run","runStamp":"<timestamp>"}`), written together with its first
record and carried into each rotated archive.
At startup the leftover `latest.ndjson` belongs to the previous run; it is
renamed using the `runStamp` from its metadata line, so the file is always
grouped under the run that actually wrote it. Legacy files without a metadata
line fall back to the file's own timestamps — that fallback can only pick a
wrong time for files written before the metadata line existed.
Interrupted `.rolling`/`.tmp` files are recovered and stale `.tmp` outputs are
removed on the next start. Compression happens off the main thread; archives
are pruned oldest-first to satisfy both the count and total-byte limits.

## Error logging

The logger's `err` serializer keeps only bounded, useful error fields (`type`,
`message`, `stack`, `code`, request URL/method, timings, bounded causes) and
never serializes got's resolved `RequestOptions` tree — in particular the TLS
certificate authority chain and request bodies that caused the log bloat in
issue #486. Pino `redact` paths for `options.https.certificateAuthority`/`ca`
remain as defense in depth. Dawn telemetry upload failures are additionally
throttled: repeated identical failures log once with a `suppressed` count
instead of one error per bundle.

## Notes

- Netease Cloud Music's own renderer logs (`name: "app"`, forwarded by the
  `app.log` call) are excluded from the log file by default. The `app.logToFile`
  setting — exposed as "输出网易云音乐日志到日志文件" in the manage UI's Debug
  section — re-enables them for the file sink. The filter sits in the file
  transport pipeline, so the setting never affects console output and takes
  effect without a restart.
- `trace` is very verbose. Runtime rotation bounds `latest.ndjson`, but a long
  trace session still produces many archives; retention keeps the newest ones
  within the budget.
- File writes are asynchronous; pending records are flushed on shutdown. A
  `fatal` log only guarantees delivery to the transport worker's buffer;
  pending async compression is recovered on the next start.
- Preload logs are forwarded to the main process. The main logger's level
  decides what is written, but the IPC message is still sent.
