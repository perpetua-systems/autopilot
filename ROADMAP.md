# Roadmap

Draft. Autopilot plans the first item that Perpetua's code doesn't have yet, so the order matters.

1. **Protocol.** A Cargo project, with `/target` in `.gitignore`, that can parse and write RESP2, including incomplete and invalid input.
2. **Server.** A TCP server on port 6379 that handles many clients at once and answers `PING` and `ECHO`. Unknown commands get an error, and values can be up to 512 MB, as in Redis.
3. **Strings.** `SET`, `GET`, `DEL` and `EXISTS`, safe for any bytes in keys and values.
4. **Expiry.** `EXPIRE`, `TTL`, `PERSIST`, and the `EX` and `PX` options of `SET`. An expired key is never returned.
5. **Expiry cleanup.** Expired keys that nobody reads are removed in the background.
6. **Counters.** `INCR`, `DECR`, `INCRBY` and `DECRBY`, with the same errors as Redis.
7. **More string commands.** `MGET`, `MSET`, `APPEND`, `STRLEN`, and the `NX` and `XX` options of `SET`.
8. **Memory limit.** A configurable maximum, with the least recently used keys removed first.
9. **Operations.** `DBSIZE`, `FLUSHDB`, `INFO`, and a clean shutdown on SIGTERM.
10. **Hashes.** `HSET`, `HGET`, `HDEL`, `HGETALL` and `HLEN`.
