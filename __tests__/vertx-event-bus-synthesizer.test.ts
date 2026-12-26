/**
 * Vert.x event-bus bridge.
 *
 * `eventBus.publish(address, …)` has no static edge to the `consumer(address, …)`
 * that receives it: the address is the only thing the two share. This covers how
 * the address is read (literals, constants, concatenations, helpers, templates),
 * how a project's own wrappers around the bus are seen through on both sides, the
 * SockJS bridge to a browser's `registerHandler`, and — as much as any of that —
 * what must stay unlinked.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { CodeGraph } from '../src';

interface Hop { source: string; target: string; event: string; tier: string | null; registeredAt: string }

describe('vertx-event-bus synthesizer', () => {
  let dir: string;
  let cg: CodeGraph | null;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vertx-bus-')); cg = null; });
  afterEach(() => { cg?.close?.(); fs.rmSync(dir, { recursive: true, force: true }); });

  const write = (rel: string, body: string) => {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  const hops = (): Hop[] => (cg as any).db.db
    .prepare(
      `SELECT s.name source, t.name target, json_extract(e.metadata,'$.event') event,
              json_extract(e.metadata,'$.tier') tier, json_extract(e.metadata,'$.registeredAt') registeredAt
       FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
       WHERE json_extract(e.metadata,'$.synthesizedBy') = 'vertx-event-bus'
       ORDER BY s.name, t.name`
    )
    .all();
  const index = async (): Promise<Hop[]> => {
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    return hops();
  };
  const pairs = (found: Hop[]) => found.map((h) => `${h.source}>${h.target}`);

  it('links publish, send and request to the consumers of the same literal address', async () => {
    write('shop/OrderSender.java', `package shop;
import io.vertx.core.Vertx;
import io.vertx.core.eventbus.EventBus;
class OrderSender {
    private final Vertx vertx;
    private final EventBus bus;
    OrderSender(Vertx vertx) { this.vertx = vertx; this.bus = vertx.eventBus(); }
    void created() { vertx.eventBus().publish("orders.created", "x"); }
    void price() { bus.<String>request("orders.price", "x"); }
    void unheard() { bus.send("orders.unheard", "x"); }
}
`);
    write('mail/MailVerticle.java', `package mail;
import io.vertx.core.AbstractVerticle;
import io.vertx.core.eventbus.EventBus;
import io.vertx.core.eventbus.Message;
class MailVerticle extends AbstractVerticle {
    @Override
    public void start() {
        EventBus eb = vertx.eventBus();
        eb.consumer("orders.created", this::onCreated);
        eb.<String>localConsumer("orders.price").handler(this::onPrice);
    }
    private void onCreated(Message<String> msg) { }
    private void onPrice(Message<String> msg) { }
}
`);
    write('audit/AuditVerticle.java', `package audit;
import io.vertx.core.AbstractVerticle;
class AuditVerticle extends AbstractVerticle {
    void listen() {
        vertx.eventBus().consumer("orders.created", msg -> { record(msg.body()); });
    }
    void record(Object body) { }
}
`);
    const found = await index();
    // A method reference is the handler; a lambda is its registrar's own code.
    expect(pairs(found)).toEqual(['created>listen', 'created>onCreated', 'price>onPrice']);
    expect(found.find((h) => h.target === 'onCreated')).toMatchObject({
      event: 'orders.created', tier: null, registeredAt: 'mail/MailVerticle.java:9',
    });
  });

  it('reads an address through constants, helpers, locals and concatenation', async () => {
    write('bus/Topics.java', `package bus;
public final class Topics {
    public static final String JOBS = "jobs.";
    public static final String STOP = JOBS + "stop";
    public static String done(String id) { return JOBS + id + ".done"; }
}
`);
    write('bus/Runner.java', `package bus;
import io.vertx.core.eventbus.EventBus;
class Runner {
    private static final String LOCAL = "jobs.local";
    private final String halt = "jobs.stop";
    void halt() { eventBus.publish(halt, "x"); }
    void purge() { eventBus.publish(Names.PURGE, "x"); }
    private final EventBus eventBus;
    Runner(EventBus eventBus) { this.eventBus = eventBus; }
    void finish(String id) { eventBus.publish(Topics.done(id), "x"); }
    void stop() { eventBus.publish(bus.Topics.STOP, "x"); }
    void local() { eventBus.send(LOCAL, "x"); }
    void either(boolean one, String id) {
        String address;
        if (one) {
            address = Topics.STOP;
        } else {
            address = Topics.done(id);
        }
        eventBus.publish(address, "x");
    }
}
`);
    write('bus/Names.java', 'package bus;\ninterface Names {\n    String PURGE = "jobs.purge";\n}\n');
    write('bus/Watcher.java', `package bus;
import static bus.Topics.STOP;
import io.vertx.core.eventbus.EventBus;
import io.vertx.core.eventbus.Message;
class Watcher {
    void watch(EventBus eventBus, String jobId) {
        String address = "jobs." + jobId + ".done";
        eventBus.consumer(address, this::onDone);
        eventBus.consumer(STOP, this::onStop);
        eventBus.consumer("jobs.purge", this::onPurge);
        eventBus.consumer(String.format("jobs.%s", "local"), this::onAny);
    }
    void onDone(Message<String> m) { }
    void onStop(Message<String> m) { }
    void onPurge(Message<String> m) { }
    void onAny(Message<String> m) { }
}
`);
    const found = await index();
    // `jobs.*` is not `jobs.local`: two addresses pair only when they read the same.
    // Declared bare and set in both branches, an address is either of the two.
    expect(found.map((h) => `${h.source}>${h.target} ${h.event}`)).toEqual([
      'either>onDone jobs.*.done',
      'either>onStop jobs.stop',
      'finish>onDone jobs.*.done',
      'halt>onStop jobs.stop',
      'purge>onPurge jobs.purge',
      'stop>onStop jobs.stop',
    ]);
  });

  it("sees through a project's own wrappers, and across the SockJS bridge into the browser", async () => {
    write('back/Events.java', `package back;
import io.vertx.core.eventbus.EventBus;
public final class Events {
    private static EventBus bus;
    public static void push(String address, Object body) {
        bus.publish(address, body);
    }
}
`);
    write('back/Consumers.java', `package back;
import io.vertx.core.Handler;
import io.vertx.core.eventbus.EventBus;
import io.vertx.core.eventbus.Message;
public final class Consumers {
    public static <T> void on(EventBus bus, String address, Handler<Message<T>> handler) {
        bus.consumer(address, guarded(address, handler));
    }
    static <T> Handler<Message<T>> guarded(String address, Handler<Message<T>> handler) { return handler; }
}
`);
    write('back/OrderService.java', `package back;
class OrderService {
    void announce(String orderId) {
        Events.push("order." + orderId + ".update", "x");
    }
}
`);
    write('back/OrderAudit.java', `package back;
import io.vertx.core.eventbus.EventBus;
import io.vertx.core.eventbus.Message;
class OrderAudit {
    void listen(EventBus eventBus, String orderId) {
        Consumers.on(eventBus, "order." + orderId + ".update", this::onUpdate);
    }
    void onUpdate(Message<Object> msg) { }
    void onReset(Message<Object> msg) { }
    void listenReset(EventBus eventBus) { Consumers.on(eventBus, "order.reset", this::onReset); }
}
`);
    write('front/package.json', '{"name":"front","dependencies":{"vertx3-eventbus-client":"^3.9.4"}}');
    write('front/src/client.ts', `import type EventBus from 'vertx3-eventbus-client'

export class BridgeClient {
    private open: EventBus | null = null

    subscribe(address: string, handler: (msg: unknown) => void): void {
        const bus = this.open
        if (bus) this.register(bus, address, handler)
    }

    private register(bus: EventBus, address: string, handler: (msg: unknown) => void): void {
        bus.registerHandler(address, {}, handler)
    }

    reset(bus: EventBus): void {
        bus.send('order.reset', {})
    }
}

export const bridgeClient = new BridgeClient()
`);
    write('front/src/topics.ts', "export function orderTopic(id: string): string {\n    return `order.${id}.update`\n}\n");
    write('front/src/useTopic.ts', `import {bridgeClient} from './client'

export function useTopic(address: string | null, handler: (msg: unknown) => void): void {
    if (address) bridgeClient.subscribe(address, handler)
}
`);
    write('front/src/useOrder.ts', `import {useTopic} from './useTopic'
import {orderTopic} from './topics'

export function useOrder(id: string | null): void {
    useTopic(id ? orderTopic(id) : null, () => { refresh() })
}

export function refresh(): void { }
`);
    write('front/src/store.ts', `import {bridgeClient} from './client'

export class OrderPanel {
    follow(orderId: string): void {
        const topic = \`order.\${orderId}.update\`
        bridgeClient.subscribe(topic, () => { this.reload() })
    }
    reload(): void { }
}
`);
    const found = await index();
    expect(found.map((h) => `${h.source}>${h.target} ${h.event} ${h.tier}`)).toEqual([
      'announce>follow order.*.update server→client',
      'announce>onUpdate order.*.update null',
      'announce>useOrder order.*.update server→client',
      'reset>onReset order.reset client→server',
    ]);
  });

  it('leaves unlinked what the address does not prove', async () => {
    // Guava's EventBus, a Kafka producer and a Redis client share the verbs, not the bus.
    write('a/Others.java', `package a;
import com.google.common.eventbus.EventBus;
class Others {
    EventBus events;
    Producer producer;
    void guava() { events.publish("news.posted", "x"); }
    void kafka() { producer.send("news.posted", "x"); }
}
`);
    write('a/Mixed.java', `package a;
import io.vertx.core.eventbus.EventBus;
import io.vertx.redis.client.RedisAPI;
class Mixed {
    private EventBus bus;
    void redis(RedisAPI bus) { bus.publish("news.posted", "x"); }
    // bus.publish("news.posted", "x");
    void unknownPrefix(String prefix) { bus.publish(prefix + ".posted", "x"); }
    void fromConfig(Config config) { bus.publish(config.getString("news.posted"), "x"); }
    void reassigned(boolean b) {
        String address = "news.posted";
        if (b) address = "news.other";
        bus.publish(address, "x");
    }
    private String mutable = "news.posted";
    void rename(String to) { mutable = to; }
    void field() { bus.publish(mutable, "x"); }
    void loop(java.util.List<String> all) {
        for (String address : all) { bus.send(address, "x"); }
    }
}
`);
    write('a/Listener.java', `package a;
import io.vertx.core.eventbus.EventBus;
class Listener {
    void listen(EventBus bus, String prefix) {
        bus.consumer("news.posted", m -> { });
        bus.consumer(prefix + ".posted", m -> { });
    }
}
`);
    write('a/Sender.java', `package a;
import io.vertx.core.eventbus.EventBus;
class Sender {
    void onlyTestHears(EventBus bus) { bus.publish("news.tested", "x"); }
    void posts(EventBus bus) { bus.publish("news.posted", "x"); }
}
`);
    write('src/test/java/a/SenderTest.java', `package a;
import io.vertx.core.eventbus.EventBus;
class SenderTest {
    void hears(EventBus bus) { bus.consumer("news.tested", m -> { }); }
}
`);
    // The one real sender is linked, so the silence of the others is a decision.
    expect(pairs(await index())).toEqual(['posts>listen']);
  });

  it('follows an address constant edited in a file of its own', async () => {
    write('a/Address.java', 'package a;\nclass Address {\n    static final String PING = "ping.one";\n}\n');
    write('a/Ping.java', `package a;
import io.vertx.core.eventbus.EventBus;
class Ping {
    void ping(EventBus bus) { bus.send(Address.PING, "x"); }
}
`);
    write('a/Pong.java', `package a;
import io.vertx.core.eventbus.EventBus;
class Pong {
    void pong(EventBus bus) { bus.consumer("ping.one", m -> { }); }
}
`);
    expect(pairs(await index())).toEqual(['ping>pong']);
    write('a/Address.java', 'package a;\nclass Address {\n    static final String PING = "ping.two";\n}\n');
    await cg!.sync();
    expect(hops()).toEqual([]);
  });

  it('reads RxJava calls and a Vue component', async () => {
    write('src/Board.java', `package board;
import io.vertx.rxjava3.core.AbstractVerticle;
import io.vertx.rxjava3.core.eventbus.EventBus;
class Board extends AbstractVerticle {
    void ask(EventBus eb) { eb.<Integer>rxRequest("sensor.read", "ping").subscribe(); }
    void answer(EventBus eb) { eb.consumer("sensor.read").toFlowable().subscribe(); }
    void ranking() { vertx.eventBus().publish("board.ranking", "x"); }
}
`);
    write('web/Board.vue', `<template>
  <p>It's the board (</p>
</template>

<script>
import EventBus from 'vertx3-eventbus-client'
const bus = new EventBus('/eventbus')
export default {
  mounted() {
    bus.registerHandler('board.ranking', (err, message) => { this.ranking = message.body })
  }
}
</script>
`);
    expect((await index()).map((h) => `${h.source}>${h.target} ${h.registeredAt}`)).toEqual([
      'ask>answer src/Board.java:6',
      'ranking>mounted web/Board.vue:10',
    ]);
  });

  it('keeps two programs that use the same address apart, and one program of several modules together', async () => {
    const sender = (pkg: string, name: string, address: string) => `package ${pkg};
import io.vertx.core.eventbus.EventBus;
class Sender { void ${name}(EventBus bus) { bus.publish("${address}", "x"); } }
`;
    const receiver = (pkg: string, name: string, address: string) => `package ${pkg};
import io.vertx.core.eventbus.EventBus;
class Receiver { void ${name}(EventBus bus) { bus.consumer("${address}", m -> { }); } }
`;
    for (const app of ['one', 'two']) {
      write(`${app}/pom.xml`, '<project/>');
      write(`${app}/src/main/java/${app}/send/Sender.java`, sender(`${app}.send`, `${app}Sends`, 'news.feed'));
      write(`${app}/src/main/java/${app}/receive/Receiver.java`, receiver(`${app}.receive`, `${app}Receives`, 'news.feed'));
    }
    // Sent here and there, consumed there alone: a message between modules.
    write('api/build.gradle.kts', '');
    write('api/src/main/java/api/Sender.java', sender('api', 'apiSends', 'mail.queued'));
    write('mail/build.gradle.kts', '');
    write('mail/src/main/java/mail/Sender.java', sender('mail', 'mailSends', 'mail.queued'));
    write('mail/src/main/java/mail/Receiver.java', receiver('mail', 'mailReceives', 'mail.queued'));
    expect(pairs(await index())).toEqual([
      'apiSends>mailReceives', 'mailSends>mailReceives', 'oneSends>oneReceives', 'twoSends>twoReceives',
    ]);
  });

  it('is not put off an address by the tests that send to it', async () => {
    write('src/main/java/a/Rules.java', `package a;
import io.vertx.core.eventbus.EventBus;
class Rules {
    void changed(EventBus bus) { bus.publish("rules.changed", "x"); }
    void listen(EventBus bus) { bus.consumer("rules.changed", m -> { }); }
}
`);
    write('src/test/java/a/RulesTest.java', `package a;
import io.vertx.core.eventbus.EventBus;
class RulesTest {
${Array.from({ length: 40 }, (_, i) => `    void case${i}(EventBus bus) { bus.publish("rules.changed", "x"); }\n`).join('')}}
`);
    expect(pairs(await index())).toEqual(['changed>listen']);
  });

  it('draws the link again when a sync touches a file that names an address but not the bus', async () => {
    write('back/Sender.java', `package back;
import io.vertx.core.eventbus.EventBus;
class Sender {
    void changed(EventBus bus, String id) { bus.publish("order." + id + ".update", "x"); }
}
`);
    write('front/client.ts', `import EventBus from '@vertx/eventbus-bridge-client.js'

export function live(address: string, handler: () => void): void {
    const eb = new EventBus('/eventbus')
    eb.registerHandler(address, {}, handler)
}
`);
    write('front/topics.ts', 'export function orderTopic(id: string): string {\n    return `draft.${id}.update`\n}\n');
    write('front/first.ts', `import {live} from './client'
import {orderTopic} from './topics'

export function first(id: string): void { live(orderTopic(id), () => { }) }
`);
    expect(await index()).toEqual([]);
    write('front/topics.ts', 'export function orderTopic(id: string): string {\n    return `order.${id}.update`\n}\n');
    await cg!.sync();
    expect(pairs(hops())).toEqual(['changed>first']);
    write('front/second.ts', "import {live} from './client'\n\nexport function second(id: string): void { live(`order.${id}.update`, () => { }) }\n");
    await cg!.sync();
    expect(pairs(hops())).toEqual(['changed>first', 'changed>second']);
  });

  it('produces no edges in a Java project without the bus (clean control)', async () => {
    write('shop/PlainService.java', `package shop;
class PlainService {
    private final Repo repo;
    PlainService(Repo repo) { this.repo = repo; }
    void save(String id) { repo.publish("orders.created", id); }
}
`);
    expect(await index()).toEqual([]);
  });
});
