import { Queue } from 'bullmq';
import { queueConnection } from './redis.js';

export type DispatchJob = { orderId: string } | { offerId: string };

const url = queueConnection as any;
export const queue = new Queue<DispatchJob>('dispatch', {
  connection: url,
  prefix: 'tl:bull',
  defaultJobOptions: { removeOnComplete: true, removeOnFail: true, attempts: 3, backoff: { type: 'exponential', delay: 200 } },
});
queue.on('error', (err) => console.error('queue error:', err.message));

/**
 * The job id collapses duplicate wake-ups for one order. If Redis loses a job, or we crash between
 * the database commit and this call, the sweeper finds the order again through next_dispatch_at.
 */
export const enqueueDispatch = (orderId: string) => queue.add('dispatch', { orderId }, { jobId: `dispatch-${orderId}` });
export const enqueueExpiry = (offerId: string, delay: number) =>
  queue.add('expire', { offerId }, { jobId: `expire-${offerId}`, delay });
