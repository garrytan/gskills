# Node.js Service Reliability Checklist

- **Bound every request.** Validate inputs and cap body size before doing work. Set a request deadline, give database and downstream calls timeouts within it, and propagate cancellation where supported. Await work before replying or enqueue it durably.
- **Make writes atomic.** Enforce invariants with database constraints and commit related changes in one short transaction. Keep network calls outside transactions; use a transactional outbox when a committed write must trigger an external action.
- **Make retries safe.** Retry only transient failures on idempotent operations, with bounded attempts and jittered backoff within the deadline. For retryable writes, persist the idempotency key and outcome atomically with the write; reject key reuse with different inputs.
- **Handle errors consistently.** Map expected failures to stable HTTP statuses and error codes. Return generic messages for unexpected failures; log the cause and request ID without secrets or raw payloads.
- **Bound concurrency and test races.** Cap in-flight work and queue sizes. Use real-database integration tests to verify invariants under concurrent writes, downstream timeouts, and retries after a committed response is lost.
