import { Kafka, Producer, Consumer, Admin, logLevel } from 'kafkajs';

// Silence kafkajs' v2 partitioner notice (was set via the npm script, which
// broke `npm run dev` on Windows because cmd.exe doesn't support VAR=1 syntax).
process.env.KAFKAJS_NO_PARTITIONER_WARNING ??= '1';

const KAFKA_BROKERS = (process.env.KAFKA_BROKERS || 'localhost:9092').split(',');

/** Optional namespace (e.g. "staging") so several environments can share one cluster. */
export const topicName = (base: string, prefix = process.env.KAFKA_TOPIC_PREFIX?.trim()) => (prefix ? `${prefix}.${base}` : base);

/** Monitoring jobs: API/scheduler → scan workers. */
export const KAFKA_TOPIC = topicName('area-monitoring-requests');
/** Alert events from finished scans → notifier. */
export const EVENTS_TOPIC = topicName('deforestation-events');
/** Fire hotspots from the FIRMS sweep → notifier. */
export const FIRE_TOPIC = topicName('fire-events');
/** Region scan tiles: API → region workers (fan-out, several partitions so tiles run in parallel). */
export const REGION_TOPIC = topicName('region-tile-jobs');
/** Night watch (poaching risk map): one part's map or radar check per message, worked one at a time. */
export const RISK_TOPIC = topicName('risk-map-jobs');
/** Night watch triggers (night heat / radar change near a top-1 % cell), deduplicated in Redis by the consumer. */
export const RISK_TRIGGER_TOPIC = topicName('risk-triggers');
export const ALL_TOPICS = [KAFKA_TOPIC, EVENTS_TOPIC, FIRE_TOPIC, REGION_TOPIC, RISK_TOPIC, RISK_TRIGGER_TOPIC];
/** Partitions per topic. Tiles are keyed by tile id, so they spread over all partitions. */
export const REGION_PARTITIONS = Number(process.env.REGION_PARTITIONS) || 4;
const partitionsFor = (topic: string) => (topic === REGION_TOPIC ? REGION_PARTITIONS : 1);

const kafka = new Kafka({
  clientId: 'canopywatch',
  brokers: KAFKA_BROKERS,
  logLevel: logLevel.WARN,
});

let topicsReady: Promise<void> | null = null;
function ensureTopicsExist(): Promise<void> {
  topicsReady ??= (async () => {
    const admin: Admin = kafka.admin();
    await admin.connect();
    try {
      const existing = await admin.listTopics();
      const missing = ALL_TOPICS.filter((t) => !existing.includes(t));
      if (missing.length) {
        await admin.createTopics({ topics: missing.map((topic) => ({ topic, numPartitions: partitionsFor(topic), replicationFactor: 1 })) });
        console.log(`[Kafka] Created topics: ${missing.join(', ')}`);
      }
    } finally {
      await admin.disconnect();
    }
  })().catch((err) => { topicsReady = null; throw err; });
  return topicsReady;
}

export class DeforestationProducer {
  private producer: Producer;
  private connected = false;

  constructor() {
    this.producer = kafka.producer();
  }

  get isConnected() { return this.connected; }

  async connect() {
    if (!this.connected) {
      await ensureTopicsExist();
      await this.producer.connect();
      this.connected = true;
      console.log('[Kafka] Producer connected');
    }
  }

  /** Sends a JSON message. Keyed by aoi_id so one AOI's messages stay ordered on a partition. */
  async send(message: any, topic: string = KAFKA_TOPIC) {
    await this.connect();
    await this.producer.send({
      topic,
      messages: [{ key: message?.aoi_id ? String(message.aoi_id) : undefined, value: JSON.stringify(message) }],
    });
    console.log(`[Kafka] → ${topic} (${message?.aoi_id ?? 'no aoi'})`);
  }

  /** Sends many JSON messages in batches (an Autopilot district can queue 1500 tiles at once). */
  async sendMany(messages: any[], topic: string = KAFKA_TOPIC, batchSize = 500) {
    await this.connect();
    for (let i = 0; i < messages.length; i += batchSize) {
      await this.producer.send({
        topic,
        messages: messages.slice(i, i + batchSize).map((m) => ({ key: m?.aoi_id ? String(m.aoi_id) : undefined, value: JSON.stringify(m) })),
      });
    }
    console.log(`[Kafka] → ${topic} (${messages.length} messages)`);
  }
}

export class DeforestationConsumer {
  private consumer: Consumer;
  private running = false;

  /** `concurrency` > 1 processes that many partitions at once (one message per partition at a time). */
  constructor(groupId = 'canopywatch-workers', private topics: string[] = [KAFKA_TOPIC], private concurrency = 1) {
    // A scan can take a minute or more (satellite + context APIs). With the 30 s
    // default session the broker evicts the worker mid-scan, never sees the
    // commit and redelivers the job — so scans ran 2–4 times. Longer session
    // + manual heartbeats while the handler runs keep the member alive.
    this.consumer = kafka.consumer({
      groupId: topicName(groupId),
      sessionTimeout: 90000,
      rebalanceTimeout: 120000,
      heartbeatInterval: 3000,
    });
  }

  get isRunning() { return this.running; }

  async onMessage(callback: (message: any, topic: string) => Promise<void>) {
    await ensureTopicsExist();
    await this.consumer.connect();
    for (const topic of this.topics) await this.consumer.subscribe({ topic, fromBeginning: false });
    await this.consumer.run({
      partitionsConsumedConcurrently: this.concurrency,
      eachMessage: async ({ topic, message, heartbeat }) => {
        if (!message.value) return;
        const beat = setInterval(() => { heartbeat().catch(() => {}); }, 3000);
        // Never let one bad message throw: kafkajs would retry it forever and
        // block the partition (this is what froze the UI on a bad API key).
        try {
          const parsed = JSON.parse(message.value.toString());
          await callback(parsed, topic);
        } catch (err) {
          console.error(`[Kafka] Dropping ${topic} message after handler error:`, err);
        } finally {
          clearInterval(beat);
        }
      },
    });
    this.running = true;
    console.log(`[Kafka] Consumer listening on: ${this.topics.join(', ')}`);
  }
}

export interface TopicLag {
  topic: string;
  groupId: string;
  partitions: { partition: number; high: number; committed: number; lag: number }[];
  /** Messages produced but not yet processed by the group. */
  lag: number;
  /** Total messages ever written to the topic (sum of high watermarks). */
  produced: number;
}

/** Pure: lag per partition from topic offsets and the group's committed offsets. */
export function computeLag(
  topic: string, groupId: string,
  topicOffsets: { partition: number; high: string; low: string }[],
  committed: { partition: number; offset: string }[],
): TopicLag {
  const partitions = topicOffsets.map((t) => {
    const high = Number(t.high), low = Number(t.low);
    const c = Number(committed.find((x) => x.partition === t.partition)?.offset ?? -1);
    // -1 = group never committed: everything since the start offset is pending
    const done = c >= 0 ? c : low;
    return { partition: t.partition, high, committed: c, lag: Math.max(0, high - done) };
  });
  return {
    topic, groupId, partitions,
    lag: partitions.reduce((a, p) => a + p.lag, 0),
    produced: partitions.reduce((a, p) => a + p.high, 0),
  };
}

/** Consumer lag for each (group, topic) — what is queued but not yet handled. */
export async function consumerLag(groups: { groupId: string; topic: string }[]): Promise<TopicLag[]> {
  const admin = kafka.admin();
  await admin.connect();
  try {
    return await Promise.all(groups.map(async ({ groupId, topic }) => {
      const [offsets, committed] = await Promise.all([
        admin.fetchTopicOffsets(topic),
        admin.fetchOffsets({ groupId: topicName(groupId), topics: [topic] }),
      ]);
      return computeLag(topic, groupId, offsets, committed[0]?.partitions ?? []);
    }));
  } finally {
    await admin.disconnect();
  }
}
