import { describe, it, expect } from 'vitest';
import { interpretPoll, POLL_TIMEOUT_MS } from '../src/polling';

const t0 = 1_000_000;

describe('interpretPoll', () => {
  it('stops with the record when the job is done (regression: spinner never stopped)', () => {
    const rec = { status: 'done', areas: [0, 0, 0] };
    expect(interpretPoll({ status: 200, data: rec }, t0, t0 + 5000)).toEqual({ kind: 'done', record: rec });
  });
  it('stops with the error when the job failed', () => {
    expect(interpretPoll({ status: 200, data: { status: 'failed', error: '401' } }, t0, t0))
      .toEqual({ kind: 'failed', error: '401' });
  });
  it('keeps polling while queued/processing, 404 or network errors', () => {
    expect(interpretPoll({ status: 200, data: { status: 'queued' } }, t0, t0).kind).toBe('continue');
    expect(interpretPoll({ status: 200, data: { status: 'processing' } }, t0, t0).kind).toBe('continue');
    expect(interpretPoll({ status: 404, data: { error: 'Not found' } }, t0, t0).kind).toBe('continue');
    expect(interpretPoll({ networkError: 'ECONNRESET' }, t0, t0).kind).toBe('continue');
  });
  it('gives up after the timeout', () => {
    const later = t0 + POLL_TIMEOUT_MS + 1;
    expect(interpretPoll({ status: 200, data: { status: 'processing' } }, t0, later).kind).toBe('failed');
    expect(interpretPoll({ networkError: 'x' }, t0, later).kind).toBe('failed');
  });
  it('still reports done if it arrives right at the timeout', () => {
    expect(interpretPoll({ status: 200, data: { status: 'done' } }, t0, t0 + POLL_TIMEOUT_MS + 1).kind).toBe('done');
  });
});
