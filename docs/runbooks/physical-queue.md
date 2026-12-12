# Mac physical queue handoff

## Start the booth

Run this in Terminal on the booth Mac with its NatCut worker credentials:

~~~sh
npm run worker:cloud:physical -- --action booth
~~~

Keep the terminal open. With an empty queue, it checks that the PixCut is idle and shows **Listening for new print tickets**. Start this session before handing out the QR code. If the queue is held, the terminal shows the active ticket and its inspection command.

1. Check the ticket number and artwork in Preview. The visitor can still leave the queue while the preview is open.
2. Load a fresh 4×7 sticker sheet and type the displayed `PRINT` confirmation. The worker reserves the slot only if the preview still matches the head of the queue.
3. Once the sheet ejects, check colour registration, cut alignment, and whether the stickers peel cleanly. Type the displayed `PASS` confirmation when all three pass. The app shows the ticket as ready after the cloud acknowledges it.

The booth keeps listening after each confirmed pickup status. Press Return at an approval prompt to pause, or Ctrl+C to stop the session. For a single sheet, use `--action next`. The worker uses the `devfest-macbook` ID and keeps each worker journal and its transport checkpoints under `~/Library/Application Support/NatCut` by default. Keep the same worker ID and journal paths when recovering a ticket.

## Inspect or finish an existing ticket

The guided command prints the submission ID if a ticket needs attention. Use that ID to inspect the local transfer and QC without connecting to Firebase or the printer:

~~~sh
npm run worker:cloud:physical -- --action inspect --submission <id>
~~~

After a fully acknowledged upload, resume inspection or sync a recorded pass with:

~~~sh
npm run worker:cloud:physical -- --action review --submission <id>
~~~

The review action opens no USB session. A pass recorded during an outage stays on the Mac, so running `review` again only syncs the existing result. If framing or physical quality is uncertain, keep the ticket on hold and preserve both journals. Use the physical worker for live orders and the simulator for rehearsals.

## Send an exact packet

Set these variables to use the original hash based commands. Give each submission its own worker SQLite file.

```sh
export NATCUT_PROJECT_ID=sprout-dev-66f08
export NATCUT_DATABASE_ID=natcut
export NATCUT_ARTIFACT_BUCKET=sprout-dev-66f08-natcut-artifacts
export NATCUT_WORKER_ID=devfest-macbook
export NATCUT_SQLITE_PATH="$HOME/Library/Application Support/NatCut/queue-<exact-id>.sqlite"
export NATCUT_PHYSICAL_JOURNAL_DIR="$HOME/Library/Application Support/NatCut/physical-attempts"
```

`npm run worker:cloud:physical -- --action send --submission <exact-id> --bundle <sha256> --jpeg <sha256> --plt <sha256> --confirm 'SEND ONE SHEET'` claims only the expected queue head, rereads the pinned GCS generation, verifies the local artifact and output hashes, checks the PixCut is idle or asleep/idle with no alert or active job, and obtains the exact cloud execution lease before the first USB write. The transfer journal reserves one attempt before declaration and checkpoints every frame. A second invocation cannot resend the same job.

After a fully acknowledged upload, the ticket stays `printing`. Inspect the ejected sheet for colour and ribbon registration, cut alignment, and clean peeling. Only after all pass, run `npm run worker:cloud:physical -- --action complete` with the same four identity/hash arguments and `--confirm 'PASS COLOR CUT PEEL'`. This records a durable physical pass and publishes the exact fenced `ready` transition. The completion action never opens USB and can safely retry a lost cloud response.

If transfer acknowledgement, printer state, or physical quality is uncertain, preserve both SQLite files and the sheet. The ticket and worker slot remain held for operator reconciliation.
