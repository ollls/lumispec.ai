# Spec: Key/Value store server (C, TCC)

Status: built — documented in docs/kvstore-server.md

## 1. Request as given (verbatim)

## 11. Requirements

Numbered, with acceptance criteria. Each is independently testable.

### R1 — Basic CRUD over key/value pairs

| # | Acceptance criterion |
|---|---|
| R1.1 | `PUT /k` with body `v` returns 204 and a subsequent `GET /k` returns `200` with body exactly `v`. |
| R1.2 | A second `PUT /k` with a different body overwrites; `GET /k` returns the new value and no second entry exists (list shows one key). |
| R1.3 | `DELETE /k` returns 204; `GET /k` then returns 404; `DELETE /k` again returns 204 (idempotent). |
| R1.4 | `GET /` returns a JSON array of all live keys, sorted ascending by byte comparison, and is `[]` when empty. |
| R1.5 | `GET /stats` returns the JSON object in §9.3 with `keys` equal to the live key count from R1.4 and `value_bytes` equal to the sum of all live value lengths in bytes. |
| R1.6 | `HEAD /k` on an existing key returns 200 with `Content-Length` equal to the value length and no body; on a missing key returns 404. |
| R1.7 | A value of length 0 is storable and readable (`PUT` with empty body → 204, `GET` → 200 with empty body). |

### R2 — Key in memory, value read from file

| # | Acceptance criterion |
|---|---|
| R2.1 | After `PUT /k` with a value of N bytes, a process restart with the same `--store-file` returns the value after `GET /k`. |
| R2.2 | The value is not held in the index: after writing 100 keys of 1 MiB each, the store's reported `index_bytes` is bounded by the index budget, not by 100 MiB, and `GET` of each key succeeds. |
| R2.3 | Reading a value performs a file read: a test that replaces the value bytes on disk between requests sees the new bytes on the next `GET` without a restart (the read is on-demand, not a cached snapshot). |
| R2.4 | No `mmap` of the value region is used: the source contains no `mmap` call in the persistence or store modules, and a `GET` of a large value works on a file that is not mapped. |
| R2.5 | The in-memory part is the hash index; the on-disk part is the value bytes; the split is documented in the code's module header comment for `src/store.h`. |

### R3 — Memory cap

| # | Acceptance criterion |
|---|---|
| R3.1 | With no `--max-mem`, the cap is the machine's available memory (the value read from the OS at startup) and `GET /stats` reports it in `capacity_mib`. |
| R3.2 | `--max-mem 64` caps the store at 64 MiB; writing beyond it returns `507 Insufficient Storage` with body `{"error":"insufficient_storage", ...}` and the pair is not stored. |
| R3.3 | `--max-mem` accepts a plain integer in MiB, `0` is rejected as invalid, a value above the machine's memory is clamped to the machine's memory and a warning line is printed on stderr. |
| R3.4 | The cap is validated once at startup, before the listening socket is bound; an invalid value exits 1 with `invalid value for --max-mem: <text>` on stderr. |
| R3.5 | Exceeding the cap is never an allocation failure and never a crash: the process stays up and continues to serve other keys after a 507. |
| R3.6 | The cap is enforced over index bytes plus in-flight value buffers; a test that fills to the cap and then reads a large value still gets a correct response rather than a 507 (reads do not count against the cap). |

### R4 — Persistence

| # | Acceptance criterion |
|---|---|
| R4.1 | After `PUT`/`DELETE` and a clean `SIGTERM`, a restart with the same `--store-file` reproduces the exact key set and values. |
| R4.2 | After a `SIGKILL` between a `PUT` returning 204 and a later read, a restart reproduces the state that the 204 acknowledged (the pair is present). |
| R4.3 | After a `SIGKILL` during a `PUT` whose body was still being written, a restart does not contain that pair and the store starts cleanly. |
| R4.4 | A journal truncated mid-record (the file is cut at a byte inside a record's payload) recovers to the last complete record and the next startup rewrites the manifest with a corrected `journal_trunc_offset`. |
| R4.5 | A journal whose final record has a bad checksum is not replayed; recovery stops at the last checksum-valid record. |
| R4.6 | The on-disk layout matches §6: the manifest is 64 bytes with the documented field offsets and a valid header checksum; each journal record is `12 + payload_len + 4` bytes with a valid record checksum. |
| R4.7 | Every record carries a monotonically increasing `seq`; recovery applies records in `seq` order and the recovered state equals the last acknowledged state. |
| R4.8 | A corrupted manifest (bad magic or bad version) makes startup fail with exit code 1 and a message containing `unsupported storage format version`. |
| R4.9 | Compaction produces a snapshot and a new journal; after compaction the store restarts correctly and `/stats` `seq` is unchanged. |
| R4.10 | A `PUT` that fails `fsync` returns 500 and the pair is not present after restart. |

### R5 — Concurrency and queue

| # | Acceptance criterion |
|---|---|
| R5.1 | Two clients writing 1000 distinct keys in parallel on the same port all get 2xx/204 and the store ends with 2000 keys. |
| R5.2 | Two clients reading the same key in parallel both get the same value. |
| R5.3 | A writer and a reader on the same key in parallel never observe a torn value (a value whose length matches the header but whose bytes are from a different write). |
| R5.4 | With `--queue-size 2` and more than 2 concurrent requests, the excess clients receive `503 Service Unavailable` and the process stays up. |
| R5.5 | Requests are served in FIFO order for a single worker (`--workers 1`): a test that issues 10 sequential `PUT`s and reads the journal sees the `seq` numbers in ascending order with no gaps. |
| R5.6 | Every response is routed to the connection that sent the request: a test with 50 parallel connections on different keys sees each response body match its own key. |
| R5.7 | With `--workers 8` and 2000 parallel writes, no record in the journal has a duplicate or missing `seq`, and no value is torn. |
| R5.8 | The queue is bounded by `--queue-size`; the test for R5.4 uses a queue smaller than the number of concurrent clients. |
| R5.9 | SIGTERM drains in-flight requests, writes a final `COMMIT`, and exits 0; no request is lost or half-answered. |

### R6 — Protocol and CLI

| # | Acceptance criterion |
|---|---|
| R6.1 | `--help` prints usage listing every option in §8 with its default and exits 0. |
| R6.2 | `--version` prints a single line starting with `kvstore ` and exits 0. |
| R6.3 | `--port 0` binds an OS-chosen port and the first stdout line is exactly `listening on <host>:<port>`; a test parses that line and connects to it. |
| R6.4 | A request line with method `FETCH` returns `400 Bad Request`. |
| R6.5 | A PUT without `Content-Length` and with a body returns `400 Bad Request`. |
| R6.6 | A request with an HTTP/1.0 request line returns `400 Bad Request` with body in the §9.2 shape. |
| R6.7 | Every response includes `Content-Length` and `Connection`; a keep-alive connection serving 3 sequential GETs works. |
| R6.8 | `--store-file` and `--max-mem` are honoured: the store file appears at the given path and the cap appears in `/stats`. |
| R6.9 | An unknown option exits 1 with `unknown option: --<text>` on stderr. |
| R6.10 | Binding to a port already in use exits 1 with a message containing `address already in use`. |

### R7 — Abstraction and layering

| # | Acceptance criterion |
|---|---|
| R7.1 | Each module has a header in `src/` and its public type is declared as `struct <name>;` with the definition in the `.c` file only. |
| R7.2 | A test can build the store module alone (no HTTP) and exercise PUT/GET/DELETE/list/stats through the store's public functions. |
| R7.3 | The store and persistence modules contain no socket, `errno`-to-HTTP-status, or JSON code; a grep of `src/store.c` and `src/persist.c` finds no `http`, `socket`, `listen`, `send`, `Content-Length`, or status-code identifier. |
| R7.4 | `src/backend.h` declares a backend interface with at least `open`, `append`, `read_at`, `truncate`, `close` and a `vtable`-style function table; a second backend (a memory-backed one used only by tests) satisfies the same interface and the store works unchanged against it. |
| R7.5 | Every library function returns `kv_error`; no library function returns `void` where a failure is possible, and no library function calls `exit`, `abort`, or `assert` on client-controlled input. |
| R7.6 | All allocation goes through the checked wrapper in `kv_alloc.h`; a grep of `src/*.c` finds no bare `malloc`/`calloc`/`realloc` outside that file. |
| R7.7 | Allocation failure is reported: a test that forces the allocator to fail (a test-only injectable limit) makes a PUT return 500 and the process keeps running. |
| R7.8 | The store module has no knowledge of the transport's request/response types; the task type in `src/queue.h` is the only bridge, and `src/queue.h` includes no `src/http.h`. |

### R8 — Build and test infrastructure

| # | Acceptance criterion |
|---|---|
| R8.1 | `make` builds with `tcc` and produces `build/kvstore` plus object files under `build/obj/`. |
| R8.2 | `make test` builds and runs every `tests/test_*.c` and exits non-zero if any fails, printing one line per test file with pass/fail. |
| R8.3 | Library objects are built separately from the server binary and from each test binary; a test links the store/persist objects directly, not the server binary. |
| R8.4 | Compiler flags include `-std=c99 -Wall -Wextra -Werror` in the default build, and `-O2 -DNDEBUG` for release; `make debug` adds `-g -O0 -fsanitize=address,undefined` where the compiler supports it. |
| R8.5 | The test harness is a small in-tree macro set (`tests/kv_test.h`) with `KV_ASSERT`, `KV_ASSERT_EQ`, `KV_ASSERT_STR_EQ`, `KV_RUN(name)` and a `main` that prints `PASS`/`FAIL` per case and returns a non-zero exit code when any fails; no external test framework is vendored or required. |
| R8.6 | Unit tests cover the store (CRUD, cap, list ordering) and the persistence module (format, recovery, torn records) against a temporary directory created and removed per test. |
| R8.7 | An integration test spawns the server on an ephemeral port (taking `$LUMISPEC_PORT_BASE`/`$LUMISPEC_PORT_COUNT` when set, else a default in the 49152–65535 range), drives it with real HTTP client calls, and kills it in a `teardown` that always runs. |
| R8.8 | A crash-recovery test is deterministic: it uses a `SIGKILL` at a controlled point (a marker written to a pipe right before the kill, or a test-only `--crash-after N` debug flag), then restarts the server and asserts the recovered state. |
| R8.9 | A concurrency test is deterministic in its assertions: it asserts the outcome set (2000 keys, no torn values, no duplicate seq) and never the interleaving order. |
| R8.10 | `make clean` removes `build/` and `dist/`; `.gitignore` covers them. |
| R8.11 | The build works from a clean clone with only `tcc`, `make`, and the C library present: `make test` on a fresh checkout passes. |

### R9 — TCC constraints

| # | Acceptance criterion |
|---|---|
| R9.1 | The code compiles with `tcc -std=c99 -Wall -Wextra -Werror` with no error and no warning. |
| R9.2 | Atomics: the queue uses `<stdatomic.h>` if tcc supports it; the build detects this with a `configure`-style `test-atomic.c` probe compiled by `make probe-atomic` and sets `HAVE_STDATOMIC`; when absent, a `pthread_mutex`-based ring buffer with explicit memory barriers via `__sync_synchronize()` is used instead, selected by `#ifdef`. |
| R9.3 | No GCC-only extension is used in library code: no `__attribute__((always_inline))` on a public function, no statement expressions, no `__builtin_*` outside the atomic fallback file, no nested functions, no `__label__`. |
| R9.4 | No VLA of a size computed from user input anywhere; all buffers are heap-allocated with a size check against `--max-key-bytes`/`--max-value-bytes`. |
| R9.5 | The on-disk header and records are serialized byte by byte; no `struct` is cast to a `void*` for reading or writing a header (strict aliasing and padding are not relied on). A test writes a manifest with known bytes and reads it back with the byte-wise reader. |
| R9.6 | Threads: `pthread` is used and the build links `-lpthread`; the code does not rely on `stdatomic` for the queue when the probe says it is unavailable. |
| R9.7 | A `make verify-tcc` target runs the full test suite with tcc and prints the tcc version, then a second target `make verify-flags` compiles every source with `-Wshadow -Wcast-qual -Wstrict-prototypes` and reports warnings. |
| R9.8 | The README documents the exact tcc version used for the verify run and the command to reproduce it. |
| R9.9 | A "verify on tcc" checklist item exists in the README as a literal list: (a) `make clean && make`, (b) `make test`, (c) `make verify-tcc`, (d) `make verify-flags`, (e) run `kvstore --help` and `--version`, (f) start the server on port 0 and drive it with `curl`. Each item is checkable by a reader. |

### R10 — Input limits

| # | Acceptance criterion |
|---|---|
| R10.1 | A key is 1..`--max-key-bytes` bytes after percent-decoding; an empty key returns 400; a key longer than the cap returns 400 with `invalid_argument`. |
| R10.2 | A key may contain any byte except `/`; a key containing `/` after decoding returns 400. A key may contain spaces, tabs, newlines, and any byte ≥ 0x20 except `/`, and percent-encoded bytes are accepted. |
| R10.3 | A value is 0..`--max-value-bytes` bytes; a value over the cap returns 413 with `payload_too_large` and the pair is not stored. |
| R10.4 | A value may contain any byte including NUL, CR, LF and `/`; the body is length-prefixed by `Content-Length`, not NUL-terminated, so binary values round-trip exactly. A test stores 1 MiB of random bytes and reads them back byte-identical. |
| R10.5 | `--max-key-bytes` and `--max-value-bytes` are validated at startup: 0 is rejected, a value above `SIZE_MAX` is rejected, each exits 1 with `invalid value for --<flag>: <text>`. |
| R10.6 | `--port` accepts 0..65535; 65536 exits 1 with the invalid-value message; a negative or non-numeric value exits 1 the same way. |
| R10.7 | `--store-file` may be any path; a path whose directory does not exist fails at startup with exit 1 and a message containing `cannot create`. |
| R10.8 | The path may contain spaces, newlines and tabs; the value is taken verbatim from argv with no shell-style splitting. |
| R10.9 | A request larger than the server's read buffer bound (fixed at 64 KiB of request line + headers) returns 400 and the connection is closed; the body of an over-long request is discarded rather than read into memory. |

### R11 — Error reporting

| # | Acceptance criterion |
|---|---|
| R11.1 | Every non-2xx response body parses as JSON with exactly the keys `error`, `message`, `request_id` and no others. |
| R11.2 | The `error` string is one of the nine codes in §9.2 and matches the route's failure: a missing key is `not_found`, a full queue is `queue_full`, a cap breach is `insufficient_storage`. |
| R11.3 | `request_id` is a positive integer increasing across requests in one process. |
| R11.4 | A storage failure during recovery at startup exits 1 with a message containing `storage recovery failed: <reason>`. |
| R11.5 | No library function ever writes to stderr; only `main` and the CLI parser do. |

## 12. Assumed

- The request's "Value getting red from file" is read as "value read from file": values are stored on disk and read on demand, keys stay in RAM (§5).
- The request's "atomic queue in front" is taken as a bounded FIFO ring buffer in front of the store, not as a lock-free store; the store keeps one mutex and the queue absorbs the concurrency (§10).
- HTTP/1.1 over TCP is chosen over a custom binary protocol because it is testable with `curl` and standard tools (R6, R8.7).
- A single process with a mutex-protected store plus a queue is chosen over a sharded lock-free store: it is deterministic to test and fits TCC's limited atomic support (§10, R9.2).
- Percent-decoding of the path is the key encoding, since `/` cannot appear in a key and is the path separator (R10.2).
- The default port is 7379 and the default storage file is `kvstore.journal`; both are overridable (R6.8).
- "all available memory" means the value read from the OS at startup (`sysconf`/`getrusage`/`/proc/meminfo` fallback), not a fixed number (R3.1).

## 13. Open questions

- Does the 204-after-fsync guarantee need to survive a `fsync` that returns success but is later found to have been lost by the storage device? Out of scope for this spec.
- Should `/admin/compact` be authenticated or rate-limited? Currently unauthenticated and synchronous.
- Is a value larger than `--max-value-bytes` ever allowed to stream from disk to client (chunked transfer)? Currently rejected with 413.
- Should the index support a maximum key count separate from the byte cap? Currently only a byte cap.
- What is the exact tcc version on the target machine, and does its `<stdatomic.h>` probe succeed? The probe in R9.2 must be run before the atomic design is fixed.

## 14. Where it touches the code (not requirements)

The repository is currently empty apart from `.lumispec/agents/*.md` (the agent definitions for this workflow). There is no `plans/` directory yet; `source_read` on `plans` returns "File not found: plans". There is no `Makefile`, no `src/`, no `tests/`, no `README.md`, and no existing C code, so every name in §4, §8, §9 and §14 below is a new file this spec introduces rather than an existing one.

Conventions the requirements follow from the existing agent definitions (read in `.lumispec/agents/`):

- A test that starts a server must take its port from `$LUMISPEC_PORT_BASE` (up to `$LUMISPEC_PORT_COUNT` ports from it) when set, else a default, and never a fixed number alone — R8.7 states this because the Coder and Tester agents both require it.
- The build file and any shared header have exactly one owner among the build parts; `.gitignore` for build output belongs to that same owner — R8.10 covers it.
- Test naming in a project with no tests uses the language's usual form; for C the spec fixes `tests/test_<feature>.c` (R8.2, R8.5) so the Tester and Closer agents can find the convention.
- `make clean` and a fresh-clone `make test` are the reproduction command named in R8.11 and R9.9.

Facts a builder needs that this spec does not decide: the exact tcc version and whether its `<stdatomic.h>` probe succeeds (R9.2, run `make probe-atomic` first); whether the target kernel supports `fsync` on the chosen filesystem (R4.2, R4.10 depend on it); and whether `pthread` is available as a shared or static library on the target (R9.6).
