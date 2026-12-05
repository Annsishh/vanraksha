import { describe, it, expect } from 'vitest';
import { topicName } from '../backend/distributed/kafka_wrapper';

describe('topicName', () => {
  it('namespaces topics only when a prefix is set', () => {
    expect(topicName('fire-events', undefined)).toBe('fire-events');
    expect(topicName('fire-events', '')).toBe('fire-events');
    expect(topicName('fire-events', 'staging')).toBe('staging.fire-events');
  });
});
