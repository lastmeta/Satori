# The daily run

In the Satori phone app, every wallet of this app's list predicts once a day with the app closed. On only where the app
says it runs the job: its web view puts `window.satoriGoDaily === true` in the page before the site's code. A browser,
and a phone app without the job, have nothing of it.

## The rules (`src/neuron/daily.js`)

- The first prediction the app sends saves the time of day. A run's day begins at that time and lasts to that time the
  next day. Its run is due from its start until finished; one not finished when the next day starts is lost to it.
- Each wallet in turn, two parts each: the Satori Service's predictions (`offchain`) and the Satori contract's batch
  (`game`). A wallet that already sent since the day began is counted, not predicted again. A part that failed for now
  is tried again alone, after 2, 10, 30 min, then hourly.
- On from the start; off stops it. Kept in IndexedDB `satori/app`, `daily`.

## A wallet's part (`src/neuron/dailywallet.js`)

The open wallet runs by its running parts. Every other is opened from its own database file for its run alone and
closed; the page lets the file go before a switch, a removal or Setup's way to that wallet.

## The door and the row

- The app's job loads the page and calls `satori.runDaily()`; `satori.setDaily(on)` and `status().daily` beside it
  ([llms.txt](../../public/llms.txt)). The open page runs a due day too: at its start and at every look at the clock.
- Settings › This device › Daily predictions takes the Daily reminder's place ([push.md](push.md)): Off and On, the time
  of day, when it last ran or that it is running, and each wallet's last result (`src/ui/dailyrow.js`). No control
  changes the time. It is read at the page's start (Setup's sentence on how Satori runs goes by it too), as a run
  begins and ends, and after the switch.

## What follows from it

- A wallet not open sends its own streams to the relays and follows none.
- A run finished while the phone's clock was days ahead waits for the real date.
- A wallet with no time saved yet never runs: the first prediction saves it, then a run is due at once for the current
  day and counts what was already sent. A game played by hand saves no time.
- `runDaily()` answers after the run and the open wallet's sends to the relays (a relay is tried 60 times, 250 ms apart,
  then given 10 s to answer; one that never opens never fails the run). In the phone app the open page's sends wait for a
  relay too, a browser's as before.
- A batch already on its way when the database closes for a switch or removal is not recorded; the contract refuses a
  second one that round (the same risk as reloading the page).
- Unverified: two DuckDB instances in a real phone's web view (memory), and Web Locks across two Android web views. Two
  were proven in desktop Chrome, headless.

## Seen, not changed

- A wallet not open, let go of between its two parts, also loses its relay send for that day: the send then runs on the
  closed database, and the next run only counts what was sent (read in the code, not tested).
- A wallet removed while the run holds its file logs "cycle failed … reading 'peek'": its poll under way runs on into
  the database just closed. The answer is not taken, and the page has no error.
