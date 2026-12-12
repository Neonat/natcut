import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ArtifactReader } from '@natcut/artifacts/reader';
import { preparePhysicalArtifacts, type PreparedPhysicalArtifacts } from '@natcut/printer';
import { QueuePhysicalQcJournal } from '../packages/printer/src/queue-physical-qc.ts';
import {
  prepareTransportAttempt, runTransportAttempt, SqliteTransportAttemptJournal,
  type TransportAttemptBinding, type TransportAttemptResult, type TransportMutationPort,
} from '../packages/printer/src/transport-attempt.ts';
import { createUsbTransportMutationPort } from '../src/printer-mutation-port.mjs';
import { ReadOnlyPixCut } from '../src/protocol.mjs';
import { verifyJournalArtifact } from '../apps/worker/src/artifact-verification.ts';
import type { CloudQueue, ReviewedQueueHead } from '../apps/worker/src/cloud-queue.ts';
import { type JobStore, type LocalPrintJob } from '../apps/worker/src/job-store.ts';
import type { PhaseTransition, PhysicalExecutor } from '../apps/worker/src/simulated-printer.ts';
import { prepareNextWorkerJob, publishStagedReady, runLocalJob, type WorkerResult } from '../apps/worker/src/worker.ts';

type UsbSession = {
  io: {
    read: (address: number, maxLength: number, timeoutMs: number) => Promise<Uint8Array>;
    write: (address: number, bytes: Uint8Array, timeoutMs: number) => Promise<void>;
  };
  close: () => Promise<void>;
};

type PrinterIdleProof = {
  firmwareShapeVerified: boolean;
  status: { state: number; sub: number; alerts: number[] };
  activeJobs: unknown[];
};

export type PhysicalConnection = {
  openSession: () => Promise<UsbSession>;
  inspectSession?: (session: UsbSession) => Promise<PrinterIdleProof>;
  createTransport?: (session: UsbSession) => TransportMutationPort;
};

export type ExpectedPhysicalJob = {
  submissionId: string;
  bundleSha256: string;
  jpegSha256: string;
  pltSha256: string;
  generation?: string;
  manifestHash?: string;
};

export function printerIsIdle(snapshot: PrinterIdleProof): boolean {
  return snapshot.firmwareShapeVerified === true && (snapshot.status.state === 20 || snapshot.status.state === 30) &&
    snapshot.status.sub === 2000 && snapshot.status.alerts.length === 0 &&
    snapshot.activeJobs.length === 0;
}

async function requireIdlePrinter(session: UsbSession, inspectSession?: PhysicalConnection['inspectSession']) {
  const proof = await (inspectSession ? inspectSession(session) : new ReadOnlyPixCut(session.io).physicalIdleProof());
  if (!printerIsIdle(proof)) throw new Error('Printer is not idle and clear of alerts and active jobs.');
  return proof;
}

export async function checkPhysicalPrinter({ openSession, inspectSession }: PhysicalConnection) {
  const session = await openSession();
  try {
    return await requireIdlePrinter(session, inspectSession);
  } finally {
    await session.close();
  }
}

export function transportJournalPath(directory: string, submissionId: string): string {
  if (!path.isAbsolute(directory) || !submissionId) throw new Error('A durable absolute physical journal directory and submission ID are required.');
  return path.join(directory, `${createHash('sha256').update(submissionId).digest('hex')}.sqlite`);
}

// A physical send starts from an empty, ticket-specific worker journal. Recovery of
// any prior ticket or attempt is an operator action, never another USB send.
export function assertFreshPhysicalSendJournal(store: JobStore): void {
  if (store.list().length > 0 || store.listPendingPublicStatuses().length > 0 ||
      store.listBlockingSubmissionIds().length > 0 || store.hasLiveExecutionGuard()) {
    throw new Error('Physical send requires a fresh ticket-specific worker journal; inspect the existing attempt instead of resending.');
  }
}

async function prepareJob(job: LocalPrintJob) {
  if (!job.artifactBytes) throw new Error('The local job lacks exact artifact evidence.');
  const evidence = await verifyJournalArtifact(job, job.artifactReceiptJson);
  const artifacts = await preparePhysicalArtifacts({ bytes: job.artifactBytes, receipt: evidence.receipt });
  return { evidence, artifacts };
}

export function physicalExpectation(
  submissionId: string, manifestHash: string, artifacts: PreparedPhysicalArtifacts,
): ExpectedPhysicalJob {
  return {
    submissionId, manifestHash, generation: artifacts.receipt.generation,
    bundleSha256: artifacts.receipt.descriptor.bundleSha256,
    jpegSha256: artifacts.print.sha256, pltSha256: artifacts.cut.sha256,
  };
}

function matchesExpectation(approved: ExpectedPhysicalJob, actual: ExpectedPhysicalJob): boolean {
  return approved.submissionId === actual.submissionId && approved.bundleSha256 === actual.bundleSha256 &&
    approved.jpegSha256 === actual.jpegSha256 && approved.pltSha256 === actual.pltSha256 &&
    (approved.generation === undefined || approved.generation === actual.generation) &&
    (approved.manifestHash === undefined || approved.manifestHash === actual.manifestHash);
}

export class PhysicalQueueExecutor implements PhysicalExecutor {
  private readonly now: () => string;
  private readonly onTransferResult: (result: TransportAttemptResult) => void;

  constructor(private readonly options: PhysicalConnection & {
    store: JobStore;
    workerId: string;
    journalDirectory: string;
    expected: ExpectedPhysicalJob;
    now?: () => string;
    onTransferResult?: (result: TransportAttemptResult) => void;
  }) {
    this.now = options.now ?? (() => new Date().toISOString());
    this.onTransferResult = options.onTransferResult ?? (() => undefined);
  }

  async execute(job: LocalPrintJob, transition: PhaseTransition): Promise<void> {
    const { store, workerId, journalDirectory, expected, openSession, inspectSession } = this.options;
    if (!job.eventId || job.submissionId !== expected.submissionId || job.bundleSha256 !== expected.bundleSha256) {
      throw new Error('Queue ticket or pinned bundle differs from the one approved for physical send.');
    }
    await transition('rendering', this.now());
    const { evidence, artifacts } = await prepareJob(job);
    await transition('validating', this.now());
    if (!matchesExpectation(expected, physicalExpectation(job.submissionId, job.manifestHash, artifacts)) ||
        !isDeepStrictEqual(evidence.receipt, artifacts.receipt)) {
      throw new Error('Physical packet differs from the reviewed JPEG, PLT, or immutable receipt.');
    }
    await mkdir(journalDirectory, { recursive: true });
    const journalPath = transportJournalPath(journalDirectory, job.submissionId);
    const session = await openSession();
    try {
      // Hold the same claimed USB interfaces between read-only idle check and mutation.
      await requireIdlePrinter(session, inspectSession);
      await transition('ready_to_declare', this.now());
      // The cloud execution lease is durable before reserving a transport attempt or issuing USB writes.
      await transition('declaring', this.now());
      const executionToken = store.getExecutionToken(job.submissionId);
      if (!executionToken) throw new Error('Durable cloud execution token is missing.');
      const binding: TransportAttemptBinding = {
        submissionId: job.submissionId, eventId: job.eventId, workerId,
        executionToken, manifestHash: job.manifestHash, receipt: artifacts.receipt,
      };
      const journal = new SqliteTransportAttemptJournal(journalPath);
      let result: TransportAttemptResult;
      try {
        result = await runTransportAttempt(artifacts, binding, {
          journal, transport: this.options.createTransport?.(session) ?? createUsbTransportMutationPort(session.io),
        });
      } finally {
        journal.close();
      }
      this.onTransferResult(result);
      await transition('needs_reconciliation', this.now(), result.reason);
    } finally {
      try { await session.close(); } catch { /* The durable attempt still requires reconciliation. */ }
    }
  }
}

type PhysicalWorkerContext = {
  store: JobStore;
  workerId: string;
  journalDirectory: string;
};

export async function sendPhysicalQueueJob(options: PhysicalWorkerContext & PhysicalConnection & {
  expected: ExpectedPhysicalJob;
  reviewedHead?: ReviewedQueueHead;
  cloud: CloudQueue;
  artifactReader: ArtifactReader;
  onPrinterPreflight?: (snapshot: PrinterIdleProof) => void;
}): Promise<{ stage: 'preparation' | 'execution'; result: WorkerResult; transferResult?: TransportAttemptResult }> {
  const { store, expected } = options;
  assertFreshPhysicalSendJournal(store);
  // Check the printer before claiming a cloud slot. The executor checks it
  // again while holding the same USB session used for the declaration.
  const snapshot = await checkPhysicalPrinter(options);
  options.onPrinterPreflight?.(snapshot);
  const deps = { ...options, expectedSubmissionId: expected.submissionId };
  const prepared = await prepareNextWorkerJob(deps, {
    recoverCompletion: false, ...(options.reviewedHead ? { reviewedHead: options.reviewedHead } : {}),
  });
  if (prepared.kind !== 'prepared') return { stage: 'preparation', result: prepared };
  let transferResult: TransportAttemptResult | undefined;
  const executor = new PhysicalQueueExecutor({
    ...options,
    onTransferResult(result) { transferResult = result; },
  });
  const result = await runLocalJob({ ...deps, executor }, prepared.job);
  return { stage: 'execution', result, ...(transferResult ? { transferResult } : {}) };
}

async function preparePhysicalReview(
  { store, workerId }: PhysicalWorkerContext,
  submissionId: string,
) {
  const job = store.getBySubmissionId(submissionId);
  const token = store.getExecutionToken(submissionId);
  if (!job?.eventId || !token || !['declaring', 'uploading_cut', 'uploading_image', 'printing', 'cutting',
    'needs_reconciliation', 'ready'].includes(job.state)) return null;
  const { evidence, artifacts } = await prepareJob(job);
  const expected = physicalExpectation(job.submissionId, job.manifestHash, artifacts);
  const prepared = prepareTransportAttempt(artifacts, {
    submissionId, eventId: job.eventId, workerId,
    executionToken: token, manifestHash: evidence.manifestHash, receipt: artifacts.receipt,
  });
  return prepared ? { job, expected, evidenceHash: prepared.evidenceHash } : null;
}

export async function inspectPhysicalQueueJob(options: PhysicalWorkerContext, submissionId: string) {
  const review = await preparePhysicalReview(options, submissionId);
  if (!review) throw new Error('The ticket has no recognized local physical execution.');
  const { job, expected, evidenceHash } = review;
  const journal = new QueuePhysicalQcJournal(transportJournalPath(options.journalDirectory, submissionId), { readOnly: true });
  try {
    const attempt = journal.inspect(submissionId, evidenceHash);
    if (job.state === 'ready' && !attempt.pass) throw new Error('The locally ready ticket lacks a verified physical pass.');
    return { ...attempt, expected, queueNumber: job.queueNumber, acknowledged: job.completionAcknowledgedAt !== null };
  } finally {
    journal.close();
  }
}

export async function completeObservedPhysicalJob(options: {
  store: JobStore;
  cloud: CloudQueue;
  workerId: string;
  journalDirectory: string;
  expected: ExpectedPhysicalJob;
  now?: () => string;
}): Promise<WorkerResult> {
  const { store, cloud, workerId, journalDirectory, expected } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const guard = randomUUID();
  if (!store.tryAcquireExecutionGuard(guard, process.pid)) return { kind: 'busy', submissionId: expected.submissionId };
  try {
    const review = await preparePhysicalReview(options, expected.submissionId);
    if (!review || !matchesExpectation(expected, review.expected)) {
      return { kind: 'needs_reconciliation', submissionId: expected.submissionId };
    }
    const { job, evidenceHash } = review;
    const pending = store.listPendingPublicStatuses();
    const physical = new QueuePhysicalQcJournal(transportJournalPath(journalDirectory, job.submissionId));
    try {
      if (job.state === 'ready') {
        // A staged or acknowledged ready state is trusted only if a pass was
        // already recorded against this exact physical transport attempt.
        if (!physical.inspect(job.submissionId, evidenceHash).pass) return { kind: 'needs_reconciliation', submissionId: job.submissionId };
        if (job.completionAcknowledgedAt) return { kind: 'completed', submissionId: expected.submissionId };
        if (pending.length !== 1 || pending[0]?.submissionId !== job.submissionId ||
            pending[0].status !== 'ready' || pending[0].updatedAt !== job.stateChangedAt) {
          return { kind: 'needs_reconciliation', submissionId: job.submissionId };
        }
      } else {
        if (pending.length > 0) return { kind: 'needs_reconciliation', submissionId: job.submissionId };
        // Save the physical observation even if the network is down. The cloud
        // completion transaction checks the exact execution lease before pickup.
        const pass = physical.recordPass(job.submissionId, evidenceHash, now());
        store.transitionAndStagePublicStatus(job.submissionId, 'ready', pass.observedAt, 'ready');
      }
    } finally {
      physical.close();
    }
  } finally {
    store.releaseExecutionGuard(guard);
  }
  return publishStagedReady(store, cloud, workerId, expected.submissionId);
}
