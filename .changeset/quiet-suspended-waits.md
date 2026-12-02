---
'@schmooky/zvuk': patch
---

Stop polling a suspended context's clock.

Every fade, the stop fade of a voice or a music, a voice's scheduled start
and region end, and the music's beat, intro and outro timers wait on the
audio clock through one internal wait. While the context was suspended, that wait kept re-arming a
timer for the time left, which a stopped clock never shortens. A wait stopped
a few milliseconds short re-armed at the browser's 4 ms clamp: about 250
wake-ups a second in a hidden tab, for as long as the browser left the tab's
timers unthrottled. The `setTimeout` scheduler behind `scheduleAt` did the same
for a task due shortly after the stop.

Neither arms a timer now while the context is not running. Each picks up on
the context's next state change: it checks the clock again once the context
runs, keeps waiting through an iOS interruption, and a close still ends the
wait as before.
