# Backend structured logging

Each application log is a single JSON line written to stdout. No new dependencies
or database writes are involved. A synchronous, bounded write failure is swallowed;
there is no fallback that prints raw data.

## Supported fields

| Field      | Policy                                                                              |
| ---------- | ----------------------------------------------------------------------------------- |
| timestamp  | Server-generated ISO 8601 UTC timestamp                                             |
| level      | info, warn or error                                                                 |
| context    | Fixed application context; unknown values become [REDACTED]                         |
| message    | Fixed event text; arbitrary text/objects become [REDACTED]                          |
| requestId  | Existing middleware/envelope ID, 8-64 ASCII letters, digits, underscores or hyphens |
| matchId    | UUID from a loaded, authorized match or a trusted server-side match event/DB row    |
| reasonCode | Shared API error code or a fixed operational event code                             |
| diagnostic | database for recognized Prisma errors; internal for other unexpected failures       |

Example (sanitized):

```json
{
  "timestamp": "2026-12-04T12:00:00.000Z",
  "level": "error",
  "context": "Socket",
  "message": "Request failed",
  "requestId": "request_example",
  "matchId": "12345678-1234-4234-8234-123456789abc",
  "reasonCode": "STALE_STATE"
}
```

HTTP middleware and each Socket handler open an isolated AsyncLocalStorage context.
The existing request ID resolver accepts a bounded opaque ID or creates a UUID when
missing/invalid. Error logging reuses that ID; it does not allocate another one.
Socket handshake lookup failures use the same resolver on the handshake request
header. Background jobs have no invented request ID.

MatchService attaches a match ID only after loading the match and authorizing the
caller. Validation failures, missing matches, unauthorized access and DB failures
before that check omit matchId. Direct client match IDs, room IDs and error details
are never used as correlation sources. HTTP currently has no match endpoint;
its error filter can use verified context if a service supplies it in the future.

The HTTP filter and Socket runHandler own request error logging. toApiError remains
a pure response mapper and does not log. Services propagate request failures rather
than logging them again. Delivery failures after persistence are separate operational
failures and do not reject the successful Ack. API responses, error messages/status,
Ack payloads and event contracts are unchanged.

## Data policy and limits

The logger supports only fixed events and LogFields, not arbitrary metadata, Error
objects or free-form messages. Central allowlisting rebuilds each output record.
Unknown fields and entire nested values/arrays are dropped without traversal or
serialization. This excludes cookies, Authorization, passwords, access/refresh/
reconnect tokens, token hashes, database URLs and credentials, along with email,
nickname, guest/account IDs, IP addresses, socket IDs, payloads and sessions.
Messages, stacks, causes and Prisma metadata are never emitted. Cycles, bigint and
hostile toJSON methods in unsupported fields are not visited; throwing getters
on supported fields cause the log attempt to be dropped safely.

Fixed text and bounded correlation syntax keep output below 1 KiB per record and
prevent client newlines from creating extra records. The logger checks UUID syntax,
but callers must establish match provenance; syntax alone does not establish trust.
Accepted request IDs are intentionally client-controlled opaque correlation tokens.
The logger cannot distinguish a secret deliberately encoded as a syntactically
valid request ID (or placed in an authorized technical ID). Do not use credentials
as correlation IDs. There is no general-purpose secret detector or recursive
redaction API: unsupported data is omitted entirely.

The production Nest logger adapter discards arbitrary framework arguments and keeps
only severity and fixed event text, sacrificing raw framework diagnostics for data
minimization. Application startup failures have a fixed reason code. Infrastructure
errors on requests retain request correlation and safe classification, with no raw
DB message. External Docker/Prisma CLI output and third-party processes are outside
this application logger. This does not add collection, retention, sampling, metrics,
tracing, deployment configuration or monitoring.
