/** Home Assistant's wire as the adapter reads and writes it, and the websocket client that carries it. */
import { callService, createConnection, createLongLivedTokenAuth, ERR_CONNECTION_LOST, getConfig, getStates } from 'home-assistant-js-websocket';
import type { Connection } from 'home-assistant-js-websocket';
import { guardAnswerOf, guardedScript } from './codecs/guard.ts';

/** A JSON value as Home Assistant and the harness send it: the input to parsing, never its result. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }

export interface EntityState {
  state: string;
  attributes: JsonObject;
  context?: JsonObject;
  entity_id?: string;
  last_updated?: string;
  last_changed?: string;
  /**
   * Set only by the port, on a state its own write laid over before Home Assistant reported it: when the write was
   * taken, as ISO text. Such a state has no `last_updated`, which only Home Assistant stamps.
   */
  laid?: string;
}

/** With a guard, the call is made only while the guard's entity's `last_updated` is unchanged, and refused otherwise. */
export interface ServiceCall {
  service: string;
  data: JsonObject;
  target?: JsonObject;
  guard?: Guard;
}

/** `last_updated` exactly as Home Assistant's `isoformat()` gives it: the guard compares the text. */
export type Guard = { entity: string; lastUpdated: string };

/**
 * The context id Home Assistant gave, if any. A guarded call's script answers success whether it wrote or not, so its
 * response is read, and a call it did not write is refused.
 */
export function takenContext(result: unknown, guard: Guard | undefined): string | undefined {
  if (guard !== undefined) {
    const answer = guardAnswerOf(object(result).response);
    if (answer === undefined) throw new Error(`${guard.entity}: Home Assistant's answer does not say the write was made`);
    if (answer.kind === 'refused') throw new Error(`${guard.entity} changed since it was read: Home Assistant saw ${answer.seen}, not ${guard.lastUpdated}`);
  }
  const context = object(object(result).context).id;
  return typeof context === 'string' ? context : undefined;
}

/** The call did not reach Home Assistant, or its answer was lost: says nothing about the bulb or helper it was for. */
export class Unreachable extends Error {}

/** Not answered in time: refused as far as the caller knows, though Home Assistant may still make it. */
export class Unanswered extends Error {}

/** `call` rejects when Home Assistant did not take the call, else answers its context id; `probe` changes nothing. */
export interface HaClient {
  call(call: ServiceCall): Promise<string | undefined>;
  probe(): Promise<void>;
}

/**
 * Home Assistant's `call_service` has no bound of its own (an MQTT publish is bounded at 10 s, a cloud plug's call is
 * not), so one hung call would hold the queue while the heartbeat keeps the watchdog from handing the rooms back.
 */
export const CALL_TIMEOUT_MS = 15_000;

/** One unanswered list would hold the house read, and the host with it, for good; a read past this is retried. */
export const READ_TIMEOUT_MS = 30_000;

const nodeTimer = (delayMs: number, wake: () => void): (() => void) => { const handle = setTimeout(wake, delayMs); return () => clearTimeout(handle); };

export type BoundedClient = HaClient & { unansweredInARow(): number };

export interface WireState { entity_id: string; state: string; attributes: unknown; context?: unknown; last_changed: string; last_updated: string }

export interface EntityEntry { entity_id: string; area_id: string | null; device_id: string | null; labels?: string[] }
export interface DeviceEntry { id: string; area_id: string | null; labels?: string[]; identifiers?: JsonValue[] }
export interface AreaEntry { area_id: string; labels?: string[]; floor_id?: string | null }
export interface LabelEntry { label_id: string; name: string }
export type HouseRead = {
  states: readonly WireState[]; timezone: string; entities: readonly EntityEntry[]; devices: readonly DeviceEntry[];
  areas: readonly AreaEntry[]; labels: readonly LabelEntry[]; sources: Readonly<Record<string, { domain: string }>>;
};
export interface HaEvent { event_type: string; data: JsonObject }

const object = (value: unknown): JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};

/**
 * The official websocket client owns the connection, reconnects and authentication. This holds no rule: what the
 * reads and events mean is the codecs'.
 */
export class HomeAssistantClient implements HaClient {
  private readonly connection: Connection;
  private readonly subscriptions: (() => Promise<void>)[] = [];
  private readonly listeners: { name: 'ready' | 'disconnected'; callback: () => void }[] = [];

  constructor(connection: Connection) { this.connection = connection; }

  static async connect(url: string, token: string): Promise<HomeAssistantClient> {
    if (!token.trim()) throw new Error('Home Assistant token is empty');
    const connection = await createConnection({ auth: createLongLivedTokenAuth(url, token.trim()), setupRetry: 0, connectTimeout: 10_000 });
    return new HomeAssistantClient(connection);
  }

  /** A guarded call runs as a script that refuses when the guard's entity has changed; see {@link takenContext}. */
  async call(call: ServiceCall): Promise<string | undefined> {
    // Do not enter the client's suspended-connection queue with stale output.
    if (!this.connection.connected) throw new Unreachable('Home Assistant is disconnected');
    const [domain, service, extra] = call.service.split('.');
    if (domain === undefined || service === undefined || extra !== undefined) throw new Error('Invalid Home Assistant service name');
    const sent = call.guard === undefined ? callService(this.connection, domain, service, call.data, call.target)
      : this.connection.sendMessagePromise({ type: 'execute_script', sequence: guardedScript(call, call.guard) });
    // The client rejects a lost connection with the bare code, or with an error result carrying it.
    const connectionLost = (error: unknown): boolean => error === ERR_CONNECTION_LOST
      || (typeof error === 'object' && error !== null && 'error' in error && typeof error.error === 'object' && error.error !== null
        && 'code' in error.error && error.error.code === ERR_CONNECTION_LOST);
    const result: unknown = await sent.catch((error: unknown) => {
      throw connectionLost(error) ? new Unreachable('Home Assistant connection lost') : error;
    });
    return takenContext(result, call.guard);
  }

  /** Asks for Home Assistant's config: no effect, unlike a service call or the heartbeat. */
  async probe(): Promise<void> {
    if (!this.connection.connected) throw new Unreachable('Home Assistant is disconnected');
    await getConfig(this.connection);
  }

  async subscribe(event: string, callback: (event: HaEvent) => void): Promise<void> {
    const unsubscribe = await this.connection.subscribeEvents<HaEvent>(callback, event);
    this.subscriptions.push(unsubscribe);
  }

  /**
   * Home Assistant's `mqtt/subscribe` is admin-only, as `execute_script` is. Payloads arrive as text, and the
   * subscription is renewed after a reconnect, as an event's is.
   */
  async subscribeMqtt(topic: string, callback: (payload: JsonValue | undefined) => void): Promise<void> {
    const unsubscribe = await this.connection.subscribeMessage<unknown>(message => callback(object(message).payload), { type: 'mqtt/subscribe', topic });
    this.subscriptions.push(unsubscribe);
  }

  onConnection(callback: (connected: boolean) => void): void {
    for (const [name, value] of [['ready', true], ['disconnected', false]] as const) {
      const listener = () => callback(value);
      this.connection.addEventListener(name, listener); this.listeners.push({ name, callback: listener });
    }
  }

  async read(): Promise<HouseRead> {
    const [states, config, entities, devices, areas, labels, sources] = await answeredWithin(READ_TIMEOUT_MS, 'the house read', Promise.all([
      getStates(this.connection), getConfig(this.connection),
      this.connection.sendMessagePromise<EntityEntry[]>({ type: 'config/entity_registry/list' }),
      this.connection.sendMessagePromise<DeviceEntry[]>({ type: 'config/device_registry/list' }),
      this.connection.sendMessagePromise<AreaEntry[]>({ type: 'config/area_registry/list' }),
      this.connection.sendMessagePromise<LabelEntry[]>({ type: 'config/label_registry/list' }),
      this.connection.sendMessagePromise<Record<string, { domain: string }>>({ type: 'entity/source' }),
    ]));
    return { states, timezone: config.time_zone, entities, devices, areas, labels, sources };
  }

  async close(): Promise<void> {
    for (const listener of this.listeners) this.connection.removeEventListener(listener.name, listener.callback);
    this.connection.close();
    await Promise.allSettled(this.subscriptions.map(unsubscribe => unsubscribe()));
    this.subscriptions.length = 0; this.listeners.length = 0;
  }
}

function answeredWithin<T>(timeoutMs: number, what: string, answer: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = nodeTimer(timeoutMs, () => reject(new Unanswered(`Home Assistant did not answer ${what} within ${timeoutMs / 1000} s`)));
    answer.then(value => { cancel(); resolve(value); }, (error: unknown) => { cancel(); reject(error); });
  });
}

/**
 * `ha` with every call and probe rejecting {@link Unanswered} after `timeoutMs`, counted as refused, so the caller
 * moves on and retries. The default timer is Node's: the bound is the wire's, not the house clock's. A late answer
 * goes to `late` and is ignored; any answer in time, a refusal too, resets the count of calls unanswered in a row.
 */
export function bounded(ha: HaClient, late: (message: string) => void, timer: (delayMs: number, wake: () => void) => () => void = nodeTimer,
  timeoutMs = CALL_TIMEOUT_MS): BoundedClient {
  let unanswered = 0;
  const within = <T>(what: string, ask: () => Promise<T>): Promise<T> => new Promise((resolve, reject) => {
    let over = false;
    const cancel = timer(timeoutMs, () => {
      over = true; unanswered++;
      reject(new Unanswered(`Home Assistant did not answer ${what} within ${timeoutMs / 1000} s; counted as refused`));
    });
    const answered = (take: () => void, how: string) => {
      if (over) late(`lighting: ${what} ${how} after its ${timeoutMs / 1000} s timeout; ignored`);
      else { cancel(); unanswered = 0; take(); }
    };
    ask().then(value => answered(() => resolve(value), 'answered'),
      (error: unknown) => answered(() => reject(error), `failed (${error instanceof Error ? error.message : String(error)})`));
  });
  return { unansweredInARow: () => unanswered, call: call => within(call.service, () => ha.call(call)), probe: () => within('the probe', () => ha.probe()) };
}
