import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs, promisify } from 'node:util';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { createGcsArtifactReader, NATCUT_ARTIFACT_BUCKET } from '@natcut/artifacts';
import { createFirestoreCloudQueue } from '../apps/worker/src/cloud-queue.ts';
import { readCloudWorkerJournalPath, readCloudWorkerTarget } from '../apps/worker/src/cloud-worker-runtime.ts';
import { JobStore } from '../apps/worker/src/job-store.ts';
import {
  completeObservedPhysicalJob, inspectPhysicalQueueJob, sendPhysicalQueueJob, type PhysicalConnection,
} from './physical-queue-bridge.ts';
import {
  physicalWorkerJournalPath, reviewPhysicalTicket, runGuidedPhysicalTicket, validPhysicalSubmissionId,
} from './physical-queue-operator.ts';

const usage = `Mac physical queue

  --action next                         Preview and approve one queued sheet
  --action inspect --submission ID      Read the Mac's print and QC checkpoints
  --action review --submission ID       Record physical QC or sync a saved pass
  --action send                         Send one exact packet with hashes and confirmation
  --action complete                     Complete one exact packet with hashes and confirmation`;

const exactHash = /^[a-f0-9]{64}$/;
const runFile = promisify(execFile);

const openSession: PhysicalConnection['openSession'] = async () => {
  const [{ findByIds }, { openUsbSession }] = await Promise.all([import('usb'), import('../src/usb-session.mjs')]);
  const open = openUsbSession as unknown as (options: {
    usbModule: { findByIds: typeof findByIds };
  }) => ReturnType<typeof openUsbSession>;
  return open({ usbModule: { findByIds } });
};

async function ask(message: string) {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question(message)).trim();
  } finally {
    prompt.close();
  }
}

async function onPreview({ queueNumber, jpeg, cutPaths }: { queueNumber: number; jpeg: Uint8Array; cutPaths: number }) {
  const directory = await mkdtemp(path.join(tmpdir(), 'natcut-queue-preview-'));
  const image = path.join(directory, 'print.jpg');
  try {
    await writeFile(image, jpeg, { flag: 'wx', mode: 0o600 });
    console.log(`Ticket #${queueNumber} has ${cutPaths} cut paths. Preview: ${image}`);
    if (process.platform === 'darwin') await runFile('/usr/bin/open', ['-a', 'Preview', image]).catch(() => undefined);
    return await ask(`Review the preview and load one fresh 4×7 sticker sheet. Type PRINT ${queueNumber} to send it, or press Return to skip.\n> `) === `PRINT ${queueNumber}`;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function onReview({ queueNumber, printerJobId }: { queueNumber: number; printerJobId: number }) {
  return await ask(`Ticket #${queueNumber} (printer job ${printerJobId}). After the sheet ejects, check colour alignment, cut alignment, and whether the stickers peel cleanly. Type PASS ${queueNumber} only if all three pass, or press Return to leave it on hold.\n> `) === `PASS ${queueNumber}`;
}

function ticketCommand(id: string, action: 'inspect' | 'review' = 'review') {
  return `npm run worker:cloud:physical -- --action ${action} --submission ${id}`;
}

type GuidedResult = Awaited<ReturnType<typeof runGuidedPhysicalTicket>>;

function showGuidedResult(result: GuidedResult) {
  switch (result.kind) {
    case 'empty':
      console.log('The print queue is empty.');
      return;
    case 'held':
      if (result.submissionId && validPhysicalSubmissionId(result.submissionId)) {
        console.log(`The queue is held by ticket ${result.submissionId}. Check its local record with:\n${ticketCommand(result.submissionId, 'inspect')}`);
      } else {
        console.log('The queue has an active slot with an invalid ticket ID. Check the worker slot.');
      }
      break;
    case 'print_not_confirmed':
      console.log('The ticket is still available in the queue.');
      return;
    case 'quality_not_confirmed':
      console.log(`The ticket is on hold for inspection. To resume after checking the sheet:\n${ticketCommand(result.submissionId)}`);
      break;
    case 'waiting_for_cloud':
      console.log(`QC is saved locally. Ready status is waiting to sync. Retry with:\n${ticketCommand(result.submissionId)}`);
      break;
    case 'completed':
      console.log('The ticket is ready for pickup.');
      return;
    case 'send_stopped':
      console.error(`Ticket ${result.submissionId} stopped before a complete upload.`, result.reason ?? result.result);
      if (result.reason) console.error(ticketCommand(result.submissionId, 'inspect'));
      break;
    default:
      console.error('The local ticket needs attention.', result);
  }
  process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2), strict: true, allowPositionals: false,
    options: {
      help: { type: 'boolean' }, action: { type: 'string' }, submission: { type: 'string' },
      bundle: { type: 'string' }, jpeg: { type: 'string' }, plt: { type: 'string' }, confirm: { type: 'string' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const { action, submission } = values;
  if (!action || !['next', 'inspect', 'review', 'send', 'complete'].includes(action)) throw new Error(usage);
  const exact = action === 'send' || action === 'complete';
  if (action !== 'next' && (!submission || !validPhysicalSubmissionId(submission))) {
    throw new Error('A valid --submission ID is required.');
  }
  if (action === 'next' && submission !== undefined) throw new Error('The queue selects the next ticket.');
  if ((action === 'next' || action === 'review') && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error('Run this action in an interactive terminal to confirm the physical sheet.');
  }
  if (exact && (!exactHash.test(values.bundle ?? '') || !exactHash.test(values.jpeg ?? '') || !exactHash.test(values.plt ?? ''))) {
    throw new Error('Exact --bundle, --jpeg, and --plt values are required.');
  }
  if (exact && values.confirm !== (action === 'send' ? 'SEND ONE SHEET' : 'PASS COLOR CUT PEEL')) {
    throw new Error('Exact operator confirmation is required for this action.');
  }
  if (!exact && [values.bundle, values.jpeg, values.plt, values.confirm].some(value => value !== undefined)) {
    throw new Error('Use packet hashes and --confirm only with the exact send or complete action.');
  }

  process.umask(0o077);
  const stateDirectory = process.env.NATCUT_PHYSICAL_STATE_DIR ??
    path.join(homedir(), 'Library', 'Application Support', 'NatCut');
  if (!path.isAbsolute(stateDirectory)) throw new Error('NATCUT_PHYSICAL_STATE_DIR must be an absolute directory.');
  const journalDirectory = process.env.NATCUT_PHYSICAL_JOURNAL_DIR ?? path.join(stateDirectory, 'physical-attempts');
  if (!path.isAbsolute(journalDirectory)) throw new Error('NATCUT_PHYSICAL_JOURNAL_DIR must be an absolute directory.');
  const environment = exact ? process.env : {
    ...process.env,
    NATCUT_PROJECT_ID: process.env.NATCUT_PROJECT_ID ?? 'sprout-dev-66f08',
    NATCUT_DATABASE_ID: process.env.NATCUT_DATABASE_ID ?? 'natcut',
    NATCUT_ARTIFACT_BUCKET: process.env.NATCUT_ARTIFACT_BUCKET ?? NATCUT_ARTIFACT_BUCKET,
    NATCUT_WORKER_ID: process.env.NATCUT_WORKER_ID ?? 'devfest-macbook',
  };
  const target = readCloudWorkerTarget(environment);
  const context = { workerId: target.workerId, journalDirectory };

  async function openStore(id: string, existingOnly = false, readOnly = false) {
    const file = exact ? readCloudWorkerJournalPath(process.env) : physicalWorkerJournalPath(stateDirectory, id);
    if (!existingOnly) await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    return new JobStore(file, { existingOnly, readOnly });
  }

  if (action === 'inspect') {
    const store = await openStore(submission!, true, true);
    try {
      const review = await inspectPhysicalQueueJob({ ...context, store }, submission!);
      console.log(JSON.stringify({
        queueNumber: review.queueNumber, printerJobId: review.printerJobId,
        acknowledgedFrames: review.acknowledgedFrames, expectedFrames: review.expectedFrames,
        phase: review.phase, reason: review.reason, canRecordQc: review.canRecordPass,
        qcPassed: review.pass !== null, readyAcknowledged: review.acknowledged,
      }));
    } finally {
      store.close();
    }
    return;
  }

  const admin = initializeApp({ projectId: target.projectId }, 'natcut-physical-queue');
  try {
    const cloud = createFirestoreCloudQueue(getFirestore(admin, target.databaseId));
    if (action === 'next') {
      const artifactReader = createGcsArtifactReader(getStorage(admin).bucket(target.artifactBucket));
      const result = await runGuidedPhysicalTicket({
        ...context, cloud, artifactReader, openStore, openSession, onPreview, onReview,
        onTransfer: queueNumber => console.log(`The printer received ticket #${queueNumber}.`),
      });
      showGuidedResult(result);
      return;
    }

    const store = await openStore(submission!, action !== 'send');
    try {
      if (action === 'review') {
        showGuidedResult(await reviewPhysicalTicket({ ...context, store, cloud, onReview }, submission!));
        return;
      }
      const expected = {
        submissionId: submission!, bundleSha256: values.bundle!,
        jpegSha256: values.jpeg!, pltSha256: values.plt!,
      };
      if (action === 'send') {
        const artifactReader = createGcsArtifactReader(getStorage(admin).bucket(target.artifactBucket));
        const { stage, result, transferResult } = await sendPhysicalQueueJob({
          ...context, store, cloud, artifactReader, expected, openSession,
          onPrinterPreflight: snapshot => console.log(JSON.stringify({ event: 'printer_preflight', ...snapshot })),
        });
        console.log(JSON.stringify({
          event: stage === 'preparation' ? 'queue_preparation' : 'physical_queue_send', ...result, transferResult,
        }));
        if (result.kind !== 'needs_reconciliation' || transferResult?.reason !== 'physical_observation_required') {
          process.exitCode = 1;
        }
      } else {
        const result = await completeObservedPhysicalJob({ ...context, store, cloud, expected });
        console.log(JSON.stringify({ event: 'physical_queue_completion', ...result }));
        if (result.kind !== 'completed') process.exitCode = 1;
      }
    } finally {
      store.close();
    }
  } finally {
    await deleteApp(admin);
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
