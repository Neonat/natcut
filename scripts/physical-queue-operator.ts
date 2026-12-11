import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ArtifactIntegrityError, type ArtifactReader } from '@natcut/artifacts/reader';
import { preparePhysicalArtifacts } from '@natcut/printer';
import { verifySubmissionArtifact } from '../apps/worker/src/artifact-verification.ts';
import type { CloudQueue, QueueInspection } from '../apps/worker/src/cloud-queue.ts';
import type { JobStore } from '../apps/worker/src/job-store.ts';
import {
  completeObservedPhysicalJob, inspectPhysicalQueueJob, physicalExpectation,
  sendPhysicalQueueJob, type PhysicalConnection,
} from './physical-queue-bridge.ts';

export const validPhysicalSubmissionId = (id: string) => /^[A-Za-z0-9_-]{10,128}$/.test(id);

export function physicalWorkerJournalPath(directory: string, submissionId: string) {
  if (!path.isAbsolute(directory) || !validPhysicalSubmissionId(submissionId)) {
    throw new Error('Expected an absolute physical state directory and a valid submission ID.');
  }
  return path.join(directory, `queue-${submissionId}.sqlite`);
}

type PhysicalReview = Awaited<ReturnType<typeof inspectPhysicalQueueJob>>;
type ReviewOptions = {
  cloud: CloudQueue;
  store: JobStore;
  workerId: string;
  journalDirectory: string;
  onReview: (review: PhysicalReview & { printerJobId: number }) => Promise<boolean>;
};

export async function reviewPhysicalTicket(options: ReviewOptions, submissionId: string) {
  const review = await inspectPhysicalQueueJob(options, submissionId);
  if (!review.canRecordPass || review.printerJobId === null) {
    throw new Error(`Ticket #${review.queueNumber} needs reconciliation (${review.reason ?? review.phase}).`);
  }
  if (!review.pass && !await options.onReview({ ...review, printerJobId: review.printerJobId })) {
    return { kind: 'quality_not_confirmed', submissionId } as const;
  }
  return completeObservedPhysicalJob({ ...options, expected: review.expected });
}

export async function runGuidedPhysicalTicket(options: Omit<ReviewOptions, 'store' | 'cloud'> & PhysicalConnection & {
  cloud: CloudQueue & { inspectNextSubmission(): Promise<QueueInspection> };
  artifactReader: ArtifactReader;
  openStore: (submissionId: string) => Promise<JobStore>;
  onPreview: (sheet: { queueNumber: number; jpeg: Uint8Array; cutPaths: number }) => Promise<boolean>;
  onTransfer: (queueNumber: number) => void;
}) {
  const head = await options.cloud.inspectNextSubmission();
  if (head.kind !== 'queued') return head;
  const { submission, artifact } = await verifySubmissionArtifact(head.submission, options.artifactReader, AbortSignal.timeout(30_000));
  if (!validPhysicalSubmissionId(submission.id)) throw new Error('The queue head has an invalid submission ID.');
  const artifacts = await preparePhysicalArtifacts(artifact);
  const expected = physicalExpectation(submission.id, submission.manifestHash, artifacts);
  if (!await options.onPreview({
    queueNumber: submission.queueNumber,
    jpeg: new Uint8Array(artifacts.print.bytes),
    cutPaths: artifacts.cut.stats.pathCount,
  })) return { kind: 'print_not_confirmed' } as const;

  const store = await options.openStore(submission.id);
  try {
    const outcome = await sendPhysicalQueueJob({
      ...options, store, expected,
      artifactReader: {
        async read(receipt, readOptions) {
          readOptions?.signal?.throwIfAborted();
          if (!isDeepStrictEqual(receipt, artifact.receipt)) throw new ArtifactIntegrityError('The claimed receipt differs from the preview.');
          return artifact;
        },
      },
      reviewedHead: {
        submissionId: submission.id, queueNumber: submission.queueNumber, manifestHash: submission.manifestHash,
        receipt: artifact.receipt, validation: submission.validation,
      },
    });
    if (outcome.stage !== 'execution' || outcome.result.kind !== 'needs_reconciliation' ||
        outcome.transferResult?.reason !== 'physical_observation_required') {
      return {
        kind: 'send_stopped', submissionId: submission.id, result: outcome.result,
        reason: outcome.transferResult?.reason,
      } as const;
    }
    options.onTransfer(submission.queueNumber);
    return await reviewPhysicalTicket({ ...options, store }, submission.id);
  } finally {
    store.close();
  }
}
