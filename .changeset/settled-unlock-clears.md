---
'@schmooky/zvuk': patch
---

Fix `resume()` and `unlock()` doing nothing after the first `unlock()` found
the context already running.

`unlock()` kept its in-flight promise in a field and cleared it in a `finally`
inside the async function that produced it. When the context is already
running, as Chromium creates one inside a user gesture and as any browser does
where autoplay is allowed, that function has nothing to await, so its
`finally` ran before the promise was stored and the field kept a settled
promise. Every later `unlock()` and `resume()` returned it without touching the
context: `resume()` after `suspend()` left the engine silent, and so did an
`unlock()` after the OS had suspended the context.

The field is now cleared when the promise settles, after it has been stored.
The test fake starts its context suspended, which hid this; the new specs start
one running.
