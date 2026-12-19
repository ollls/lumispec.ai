# Key/Value Store Server — Specification

## Original Request

> Please, create Key/Value store server, serving basic CRUD interface, it uses all available memory, but you can request memory size by option when start. It should have persistent mechanism, we add key/val pair and it should be saved in the file and brought back upon restart. Since this is a server we need to solve parallel access to the same service port. It is OK to use atomic queue in front. Pay special attention on abstraction, use best practices for design. We will use TCC compiler, decide on build/test infrastructure. Use best practices.

---

## Requirements

### 1. Core — Key/Value Store Operations

**R1.** The store must expose the following operations, accessible as a single public interface:

- **Upsert**: given a key and a value, insert or replace the entry. Returns success/failure.
- **Read**: given a key, return the associated value. Return a distinct not-found indicator when the key does not exist.
- **Delete**: given a key, remove the entry. Return success/failure. Deleting a non-existent key must return a not-found indicator without error.
- **Enumerate**: return a list of all current keys (order unspecified).
- **Count**: return the number of entries currently stored.

**Acceptance criteria:**
- Inserting a new key/value pair, then reading that key, returns the exact value.
- Inserting the same key twice overwrites: the second value is returned on read.
- Deleting an existing key: subsequent read returns not-found.
- Deleting a non-existent key: returns not-found, no crash.
- Enumerate after three insertions returns exactly those three keys.
- Count returns 0 on empty store, 1 after one insert, 2 after a second distinct insert, 0 after deleting both.
- Operations on an empty store behave correctly (no crash, correct empty results).

---

### 2. Memory Sizing

**R2.** The server must determine its available memory at startup. The default memory budget is "use all available memory," detected at startup from the operating system's resource information (e.g., total physical memory on Linux via `/proc/meminfo` or `sysconf`).

**Acceptance criteria:**
- With no memory-size option, the server starts and logs (to stderr) the detected available memory size and the resulting budget.
- The server can allocate at least as much as the detected available memory without manual configuration.

**R3.** The user must be able to request a specific memory size via a command-line option at startup. The option value specifies a budget **in bytes of total memory allocated for the store's internal data structures** (keys, values, and any bookkeeping — i.e., total heap/arena consumption attributable to stored entries). Units: the option accepts a numeric value with an optional suffix:

| Suffix | Meaning |
|--------|---------|
| `b` or none | bytes |
| `K` or `k` | kilobytes (1024 bytes) |
| `M` or `m` | megabytes (1024×1024 bytes) |
| `G` or `g` | gigabytes (1024×1024×1024 bytes) |

Examples: `--mem=64M` (64 megabytes), `--mem=1024` (1024 bytes), `--mem=2G` (2 gigabytes).

**Acceptance criteria:**
- `--mem=16M` starts the server with a 16,777,216-byte budget; the server logs the effective budget.
- `--mem=invalid` (non-numeric) exits with a non-zero exit code and a message on stderr containing "invalid memory size".
- The budget is enforced against actual memory consumption tracked by the store.

**R4.** When the memory budget is exceeded during an upsert operation, the server must **reject the insert** (not evict). The rationale: eviction introduces LRU/LFU policy complexity that the request does not call for, and the request's emphasis on simplicity and explicit sizing favours a clear failure. The rejection response must include a message indicating the store is full (e.g., "store full: memory budget exceeded").

**Acceptance criteria:**
- Start with `--mem=256` (256 bytes). Insert enough key/value pairs to exceed the budget. The N-th insert (that exceeds the budget) returns a "full" error. Previously inserted entries remain readable.
- Delete an entry to free space; a subsequent insert within the budget succeeds again.

---

### 3. Persistence

**R5.** The on-disk format shall be a simple, human-inspectable, append-only text log. Each line records one mutation, in the format:

```
<OPERATION>\t<KEY>\t<VALUE>\n
```

Where `<OPERATION>` is one of:
- `PUT` — upsert (key and value are present)
- `DEL` — delete (no value field; the line is `DEL\t<KEY>\n`)

Keys and values are encoded as printable text; if a key or value contains tab (`\t`) or newline (`\n`), those characters must be escaped (tab → `\t` literal backslash-t, newline → `\n` literal backslash-n). Unescape on read.

**Acceptance criteria:**
- Writing a file with lines `PUT\tfoo\tbar\nDEL\tfoo\n` and replaying it leaves the store with key `foo` deleted.
- Keys/values containing special characters round-trip correctly through save and load.

**R6.** **Write timing**: Every upsert and delete must be written to the log file immediately before the operation completes (write-through). This is the simplest durability model and matches the request's intent ("we add key/val pair and it should be saved in the file").

**Acceptance criteria:**
- Kill the server process (SIGKILL) immediately after a successful upsert response. Restart: the entry is present.
- Kill the server process mid-write: the log file must be in a consistent state (the last line is either fully present or absent, never a partial line). Achieved by using atomic write (write the line to a buffer, then a single `write()` syscall to the file, with `fsync` if available and requested).

**R7.** **Atomicity on crash**: The log file must be opened in append mode. On startup (load phase), the server reads the file from beginning to end, skipping any line that is malformed (incomplete or corrupt), and replays all valid lines. The last line may be incomplete if the process crashed mid-write; the server must detect this (no trailing newline, or empty line after the last complete line) and ignore it.

**Acceptance criteria:**
- A log file whose last line is truncated (e.g., `PUT\tkey\tval`) with no trailing newline: the server ignores that line, starts with the store containing only the entries from prior valid lines.
- After a crash-recovery load, the next write appends to the file (does not overwrite).

**R8.** **Data file path** is specified by `--data=<path>` command-line option. Default: `kvstore.data` in the current working directory. If the file does not exist on startup, the server creates it. If the directory does not exist, the server exits with a non-zero code and a message on stderr containing "cannot open data file".

**Acceptance criteria:**
- Start with `--data=/tmp/test.data`: file is created, entries are written there.
- Start with `--data=/nonexistent/dir/file.data`: server exits with non-zero code and appropriate error message.
- Restart without `--data` flag: reads `kvstore.data` in cwd.

---

### 4. Concurrency

**R9.** The server must be a **single-threaded** process that accepts incoming connections on one listening port and serves them using a **work queue** pattern. The user explicitly permits "an atomic queue in front." The concurrency model is:

1. A main thread accepts new client connections (using `select`/`poll`/`epoll` or equivalent).
2. Incoming requests are placed onto an internal work queue (a FIFO of request descriptors).
3. A single worker thread dequeues and processes requests sequentially against the store.

This guarantees:
- No lost writes (serialization of all mutations).
- No torn/interleaved reads (a read sees a consistent state).
- No races on the store or the persistence file (single owner).

**R10.** The work queue must be **bounded**. If the queue reaches its capacity, the server must reject new incoming requests with a message like "server busy: queue full" and close the client connection gracefully. This prevents unbounded resource use.

**Acceptance criteria:**
- Two clients simultaneously insert the same key with different values: the final stored value is one of the two (not a third value, not corrupted). Both clients receive a success response.
- 100 sequential upserts followed by 100 reads: all 100 values are correct.
- Under load exceeding queue capacity, the server continues to serve subsequent requests after the queue drains (no permanent rejection).

---

### 5. Abstraction and Design Quality

**R11.** The code must be organized into clear layers with no layer knowing the internals of another:

- **Store engine**: the in-memory data structure and memory-budget tracking. Exposes only the operations from R1. Does not know about persistence, networking, or CLI parsing.
- **Persistence layer**: responsible for reading/writing the log file. Given a sequence of operations, it can replay them into the store and record them. Does not know how the store stores data internally.
- **Transport layer**: the network server (accepting connections, parsing protocol messages, dispatching to the store/persistence, sending responses). Does not know store internals or file formats.
- **CLI / configuration**: argument parsing, validation, startup. Does not contain business logic.

Each layer must be testable in isolation (unit tests can exercise the store without starting a server, persistence without networking, etc.).

**Acceptance criteria:**
- The store engine can be tested with only its public interface (no need to start a server or create files).
- Changing the protocol does not require changes to the store engine code.
- No global mutable state. All state is owned by a context/struct passed through the layers.

---

### 6. Toolchain and Build

**R12.** The project must compile with **TCC** (the Tiny C Compiler, `tcc`). TCC is known to support:
- C99 syntax (with some limitations)
- GCC extensions as enabled by default (e.g., statement expressions, typeof)
- It does NOT fully support C11/C17 (no `<stdatomic.h>` threads library, no `_Thread_local` reliably, no C11 variadic macros in all cases)

**Language constraint**: Use **C99** as the dialect, plus GCC extensions that TCC supports. Do NOT use:
- C11 atomics (`stdatomic.h`) — use pthread mutexes/locks instead
- C11 `_Thread_local`
- C11 anonymous unions as a requirement (use named unions)
- Designated initializers beyond C99 scope (`.field = value` in struct init is fine in C99)
- `__attribute__((cleanup))` unless confirmed to work under TCC

**R13.** Build infrastructure: a **plain Makefile** (simplest tool that works well with TCC). The Makefile must provide:

| Target | Action |
|--------|--------|
| `make` or `make all` | Compile all source files with `tcc` and link into `kvstore` binary |
| `make test` | Compile and run the test suite |
| `make clean` | Remove object files and binaries |

The Makefile must define `CC=tcc` and appropriate flags (at minimum `-Wall`). A `make debug` target should compile with `-g` for debugging.

**Acceptance criteria:**
- `make` produces `kvstore` binary with exit code 0, no warnings from `-Wall`.
- `make clean && make` works reproducibly.
- `make test` compiles tests and runs them.

**R14.** Test infrastructure: a **minimal home-grown test harness** in C. No external test framework (no Check, no CUnit, no GoogleTest). Requirements:

- A header (e.g., `test.h`) providing macros: `ASSERT(condition)`, `ASSERT_EQ(a, b)`, `TEST(name)` for test registration, and a `TEST_MAIN()` or similar entry point that runs all registered tests and reports pass/fail counts.
- Each test file is a standalone program (or grouped into a test runner binary) that exits 0 on all-pass, non-zero on any failure.
- Tests print their own output: test name, pass/fail per assertion, summary line.
- `make test` runs all test binaries and reports aggregate results.

**Acceptance criteria:**
- A test that passes an assertion prints no failure; a test that fails prints the failed condition and line, and the binary exits non-zero.
- `make test` runs all tests; output shows per-test status and a final summary (e.g., "N tests, M passed, K failed").

---

### 7. CLI Surface

**R15.** The complete command-line option set:

| Option | Argument | Default | Description |
|--------|----------|---------|-------------|
| `--port=<n>` | integer, 1024–65535 | `8080` | Listening port |
| `--host=<addr>` | string | `0.0.0.0` | Bind address |
| `--data=<path>` | file path string | `kvstore.data` | Persistence log file path |
| `--mem=<size>` | numeric + optional suffix (see R3) | system-detected | Memory budget |
| `--queue=<n>` | positive integer | `1024` | Maximum pending requests in work queue |
| `--help` | none | — | Print usage and exit |
| `--version` | none | — | Print version and exit |

Validation rules:
- Unknown option → exit non-zero with "unknown option: <opt>" on stderr.
- `--port` out of range → exit non-zero with message.
- `--mem` with invalid format → exit non-zero with "invalid memory size".
- `--queue` non-positive integer → exit non-zero with message.
- `--help` prints all options with defaults and exits 0.
- `--version` prints "kvstore <version>" and exits 0.

**Acceptance criteria:**
- `kvstore --help` exits 0 and prints option list.
- `kvstore --version` exits 0 and prints version string.
- `kvstore --port=70000` exits non-zero with an error message.
- `kvstore --port=999999` exits non-zero with an error message.
- `kvstore --mem=abc` exits non-zero with "invalid memory size".
- `kvstore` (no args) starts on port 8080 with `kvstore.data` and system memory.

---

### 8. Protocol

**R16.** The wire protocol shall be a **line-based text protocol** over TCP. Rationale:
- Testable with `netcat`/`nc` alone (no curl/HTTP stack needed).
- Matches the scope (simple CRUD, not a REST API).
- Human-readable for debugging.
- Avoids the complexity of HTTP framing, headers, content-length, etc.

Protocol definition:

**Client → Server** (one request per line, response is one line):

| Request | Format | Example |
|---------|--------|---------|
| Upsert | `PUT <key> <value>\n` | `PUT name Alice\n` |
| Read | `GET <key>\n` | `GET name\n` |
| Delete | `DEL <key>\n` | `DEL name\n` |
| Enumerate | `LIST\n` | `LIST\n` |
| Count | `COUNT\n` | `COUNT\n` |

**Server → Client** (one response line per request):

| Response | Format | Example |
|----------|--------|---------|
| Success (PUT/DEL) | `OK\n` | `OK\n` |
| Success (GET with value) | `<value>\n` | `Alice\n` |
| Not found (GET) | `ERR NOT_FOUND\n` | `ERR NOT_FOUND\n` |
| Not found (DEL) | `ERR NOT_FOUND\n` | `ERR NOT_FOUND\n` |
| List result | `KEYS <key1> <key2> ...\n` | `KEYS name age city\n` |
| Count result | `COUNT <n>\n` | `COUNT 42\n` |
| Store full | `ERR FULL\n` | `ERR FULL\n` |
| Malformed request | `ERR BAD_REQUEST\n` | `ERR BAD_REQUEST\n` |
| Server busy | `ERR BUSY\n` | `ERR BUSY\n` |

Keys and values in the protocol are whitespace-delimited text. Keys must not contain spaces (use underscores or hyphens). Values must not contain spaces (if needed, the caller must URL-encode or use base64 — the server does not decode). This is a simple protocol; richer encoding is out of scope.

**Acceptance criteria:**
- `echo "PUT foo bar" | nc localhost 8080` followed by `echo "GET foo" | nc localhost 8080` returns `bar`.
- `echo "GET nonexistent" | nc localhost 8080` returns `ERR NOT_FOUND`.
- `echo "COUNT" | nc localhost 8080` (after 2 inserts) returns `COUNT 2`.
- `echo "LIST" | nc localhost 8080` returns all keys.
- Sending an empty line or garbage returns `ERR BAD_REQUEST`.
- Sending `PUT` with no value returns `ERR BAD_REQUEST`.

---

### 9. Logging and Operational

**R17.** The server must log to **stderr** (not stdout). On startup, it must print (one line each):
- Listening port and bind address
- Memory budget (formatted)
- Data file path
- Number of entries loaded from the persistence file (0 if no file)

On shutdown (SIGINT/SIGTERM), the server must:
1. Stop accepting new connections.
2. Drain the work queue.
3. Close the data file (flush).
4. Exit with code 0.

**Acceptance criteria:**
- Starting the server prints the expected startup lines to stderr.
- Sending SIGTERM causes the server to exit cleanly with code 0.
- Data written before shutdown is present in the file on next start.

---

## Assumptions

1. **Platform**: Linux (x86_64). TCC is primarily used on Linux. The spec assumes POSIX APIs (fork not needed; threads via pthreads).
2. **Protocol choice**: Line-based text protocol (not HTTP/REST). Justified by simplicity, testability with `nc`, and the scope of the request. HTTP would add significant complexity for no stated benefit.
3. **Memory budget enforcement**: Reject on overflow rather than evict. The request says "use all available memory" and allows requesting a size — it does not mention eviction policies. Rejection is simpler and matches the explicit sizing intent.
4. **Memory detection**: Use `/proc/meminfo` (MemTotal or MemAvailable) on Linux. The `--mem` option overrides.
5. **Persistence format**: Append-only text log (not binary, not snapshot). The request says "saved in the file and brought back upon restart" — append-only is the simplest approach that meets this, allows crash recovery, and is inspectable.
6. **Single-threaded store with queue**: The request explicitly permits "an atomic queue in front." A single worker thread processing from a queue is the simplest correct model.
7. **Value encoding limitation**: Protocol values must not contain spaces (whitespace-delimited protocol). This is a simplicity trade-off; the store itself can hold any binary-safe content if the protocol layer is extended later.
8. **Version string**: A placeholder version (e.g., `0.1.0`) — the actual version number is not specified in the request.
9. **No authentication**: The request does not mention security. The server is assumed to be for local/private use.

---

## Open Questions

1. **Durability vs. latency trade-off**: The spec requires write-through (fsync on every mutation). For high-throughput workloads, this may be slow. Should there be a `--fsync=off` or `--sync-interval=<ms>` option to batch writes? The request does not specify, so the spec requires always-flush.

2. **Binary-safe keys/values in the protocol**: The whitespace-delimited protocol cannot represent keys or values with spaces. If the use case requires binary or space-containing data, a length-prefixed or base64-encoded protocol is needed. The spec limits keys/values to non-space printable text. Is this acceptable for the intended use?

3. **Thread safety of persistence file on multi-process**: The spec assumes a single server process. If multiple instances need to share a data file, file locking or a different model is required. Not addressed in the request.

4. **Graceful shutdown timeout**: The spec says "drain the work queue" on SIGTERM. Should there be a maximum drain time before forced exit? Not specified.

5. **Maximum key/value size**: The spec does not cap individual key or value sizes. For the memory-budget feature, very large values could consume the budget in one operation. Should there be a per-entry size limit? Not specified.

6. **TCC version-specific behavior**: The spec states TCC supports C99 + some GCC extensions, but TCC's exact feature set varies by version (0.9.x vs 0.9.27+). The implementer should test with the available TCC and report any C99 features that TCC rejects (e.g., `__attribute__` usage, compound literals).

7. **Memory budget accounting precision**: "Total memory consumption attributable to stored entries" is an approximation. The implementer must choose a tracking method (e.g., track sum of key+value lengths, or use malloc'd size with overhead estimates). The spec does not dictate the exact accounting method.

8. **Port conflict handling**: If the requested port is already in use, the spec does not say whether to retry or exit. The implementer should exit with a clear error message (standard practice), but this is not in the original request.

---

## Where it touches the code (not requirements)

This is a greenfield project. The directory `/home/ols/runb01-planner-1` contains:
- `.git/` — git repository with one commit: "Agents from the Lumispec templates (2026-12-14)"
- `.lumispec/agents/` — agent configuration files (planner.md, lead.md, coder.md, tester.md)
- No source files, no build system, no tests, no README

There are no existing files to integrate with, no conventions to follow beyond the agent configuration. The spec is written from scratch.

**Environment facts to verify during implementation:**
- TCC availability and version: run `tcc -version`
- Available system headers for POSIX (sys/socket.h, pthread.h, poll.h, etc.)
- Available memory detection method (confirm `/proc/meminfo` exists on target system)
- `nc` (netcat) availability for protocol testing
- `make` availability for build infrastructure

**No existing test helpers or test files** — the test harness (R14) must be created from scratch.

**No existing CLI conventions** — the CLI surface (R15) defines everything.

**No existing data format** — the persistence format (R5) is new.