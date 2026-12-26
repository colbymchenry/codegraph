/**
 * A Java lambda's parameter is an element of the collection the lambda is
 * passed to: `validators.forEach(v -> v.validate(user))` calls the
 * `validate` of what `validators` is declared to hold.
 *
 * Before, nothing typed the parameter, so the call was linked by the words of
 * its name. `validator` fits a `UserValidator` and an `OrderValidator` equally
 * well, and the first one indexed took the calls of both.
 *
 * Runs through both extraction paths, the wasm extractor and the default
 * routing (the native kernel when one is staged).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { javaLambdaAt, javaLocalWrittenAt, scanJavaLambdas } from '../src/resolution/java-lambdas';

const TYPES: Record<string, string> = {
  'User.java': 'package demo; public record User(String name) {}',
  'Order.java': 'package demo; public record Order(String id) {}',
  'OrderValidator.java': 'package demo; public interface OrderValidator { void validate(Order o); boolean accepts(Order o); }',
  'UserValidator.java': 'package demo; public interface UserValidator { void validate(User u); boolean accepts(User u); }',
};

describe.each([
  ['wasm', '0'],
  ['default routing', undefined],
] as const)('a Java lambda over a collection (%s)', (_label, kernelEnv) => {
  let dir: string;
  let cg: CodeGraph | undefined;
  let savedKernel: string | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-java-lambda-'));
    savedKernel = process.env.CODEGRAPH_KERNEL;
    if (kernelEnv === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernelEnv;
  });

  afterEach(() => {
    cg?.close();
    cg = undefined;
    if (savedKernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = savedKernel;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Index the files; answers with the project methods of `names` that a method calls. */
  const load = async (files: Record<string, string>): Promise<(from: string) => string[]> => {
    for (const [name, text] of Object.entries({ ...TYPES, ...files })) fs.writeFileSync(path.join(dir, name), text);
    const graph = (cg = await CodeGraph.init(dir, { index: true }));
    return (from) => {
      const node = graph.getNodesByKind('method').find((n) => n.name === from);
      expect(node, from).toBeDefined();
      return graph.getOutgoingEdges(node!.id).filter((e) => e.kind === 'calls')
        .map((e) => graph.getNode(e.target)!.qualifiedName.replace('demo::', '')).sort();
    };
  };

  it('links each call to the interface its own collection holds', async () => {
    const calls = await load({
      'UserService.java': `package demo;
import java.util.List;
public class UserService {
    private final List<UserValidator> validators = List.of();
    void create(User user) { validators.forEach(validator -> validator.validate(user)); }
    void onThis(User user) { this.validators.forEach((validator) -> { validator.validate(user); }); }
    void otherName(User user) { validators.forEach(x -> x.validate(user)); }
}
`,
      'OrderService.java': `package demo;
import java.util.List;
public class OrderService {
    private final List<OrderValidator> validators = List.of();
    void place(Order order) { validators.forEach(validator -> validator.validate(order)); }
}
`,
    });
    expect(calls('create')).toEqual(['UserValidator::validate']);
    expect(calls('onThis')).toEqual(['UserValidator::validate']);
    expect(calls('otherName')).toEqual(['UserValidator::validate']);
    expect(calls('place')).toEqual(['OrderValidator::validate']);
  });

  it('reads a parameter, a local, a wildcard, a bound and a collection of collections', async () => {
    const calls = await load({
      'Service.java': `package demo;
import java.util.*;
public class Service {
    private List<OrderValidator> validators;
    void parameter(Collection<UserValidator> validators, User user) { validators.forEach(v -> v.validate(user)); }
    void local(User user) {
        Set<? extends UserValidator> found = find();
        found.forEach(v -> v.validate(user));
    }
    <T extends UserValidator> void bounded(List<T> all, User user) { all.forEach(v -> v.validate(user)); }
    void nested(List<List<UserValidator>> groups, User user) {
        groups.forEach(group -> group.forEach(v -> v.validate(user)));
    }
    void sameLine(List<UserValidator> us, List<OrderValidator> os, User u, Order o) {
        us.forEach(v -> v.accepts(u)); os.forEach(v -> v.validate(o));
    }
    private Set<UserValidator> find() { return null; }
}
`,
    });
    expect(calls('parameter')).toEqual(['UserValidator::validate']);
    expect(calls('local')).toEqual(['Service::find', 'UserValidator::validate']);
    expect(calls('bounded')).toEqual(['UserValidator::validate']);
    expect(calls('nested')).toEqual(['UserValidator::validate']);
    expect(calls('sameLine')).toEqual(['OrderValidator::validate', 'UserValidator::accepts']);
  });

  it('indexes a method of some thousand lambdas in the time its size asks for', async () => {
    const count = 3_000;
    const line = '        validators.stream().filter(v -> v.accepts(user)).forEach(validator -> validator.validate(user));\n';
    const calls = await load({
      'Big.java': `package demo;
import java.util.List;
public class Big {
    private List<UserValidator> validators;
    void all(User user) {
${line.repeat(count)}    }
}
`,
    });
    expect(calls('all').filter((c) => c === 'UserValidator::validate')).toHaveLength(count);
    expect(calls('all').filter((c) => c === 'OrderValidator::validate')).toHaveLength(0);
  }, 25_000);

  it('follows a stream while its elements stay the same', async () => {
    const calls = await load({
      'Streams.java': `package demo;
import java.util.List;
public class Streams {
    private List<UserValidator> validators;
    boolean any(User user) { return validators.stream().anyMatch(validator -> validator.accepts(user)); }
    void chained(User user) {
        validators.stream()
            .filter(v -> v.accepts(user)) // not ( this
            .skip(1)
            .forEach(v -> v.validate(user));
    }
    void mapped(User user) { validators.stream().map(v -> wrap(v)).forEach(validator -> validator.validate(user)); }
    private Object wrap(UserValidator v) { return v; }
}
`,
    });
    expect(calls('any')).toEqual(['UserValidator::accepts']);
    expect(calls('chained')).toEqual(['UserValidator::accepts', 'UserValidator::validate']);
    // What `map` answers with is not read, and the name fits both interfaces.
    expect(calls('mapped')).toEqual(['Streams::wrap']);
  });

  it('links no project method when the elements are a library type', async () => {
    const calls = await load({
      'Names.java': `package demo;
import java.util.List;
public class Names {
    private UserValidator validator;
    private List<Runnable> tasks;
    void run(User user) { tasks.forEach(validator -> validator.validate(user)); }
    void field(User user) { validator.validate(user); }
}
`,
    });
    expect(calls('run')).toEqual([]);
    expect(calls('field')).toEqual(['UserValidator::validate']);
  });

  it('still links an untyped parameter that fits a type and its supertype', async () => {
    const calls = await load({
      'OrderEvent.java': 'package demo; public interface OrderEvent { String getOrderName(); }',
      'AbstractOrderEvent.java': 'package demo; abstract class AbstractOrderEvent implements OrderEvent { public String getOrderName() { return ""; } }',
      'Listener.java': `package demo;
public class Listener {
    void listen() { source().onEvent(event -> event.getOrderName()); }
}
`,
    });
    expect(calls('listen')).toHaveLength(1);
    expect(calls('listen')[0]).toMatch(/OrderEvent::getOrderName$/);
  });

  it('still links an untyped parameter whose name fits one class best', async () => {
    const calls = await load({
      'Guess.java': `package demo;
public class Guess {
    void guess(User user) { unknown().forEach(userValidator -> userValidator.validate(user)); }
}
`,
    });
    expect(calls('guess')).toEqual(['UserValidator::validate']);
  });
});

describe('scanJavaLambdas', () => {
  const at = (text: string, name: string, marker: string) => javaLambdaAt(scanJavaLambdas(text.split('\n')), name, text.indexOf(marker));

  it('ends a lambda with its argument, and reads no code in strings or comments', () => {
    const text = 'as.forEach(v -> v.a(")", \'(\' /* ) */)); bs.forEach(v -> v.b()); v.c();';
    expect(at(text, 'v', 'v.a')?.root).toBe('as');
    expect(at(text, 'v', 'v.b')?.root).toBe('bs');
    expect(at(text, 'v', 'v.c')).toBeUndefined();
  });

  it('names no collection for a chain that changes the elements, or a call it does not know', () => {
    expect(at('as.stream().map(f).filter(v -> v.a())', 'v', 'v.a')?.root).toBeNull();
    expect(at('all().forEach(v -> v.a())', 'v', 'v.a')?.root).toBeNull();
    expect(at('o.as.forEach(v -> v.a())', 'v', 'v.a')?.root).toBeNull();
    expect(at('as.submit(v -> v.a())', 'v', 'v.a')?.root).toBeNull();
    expect(at('as.sort((v, w) -> v.a(w))', 'w', 'v.a')?.root).toBe('as');
  });

  it('reads the type a local or a parameter is written with', () => {
    const text = 'void f(@A("x") final List<A> as, java.util.Set<Map<K, V>> bs, int... n) {\n  return x; var c = 1; for (Foo[] d : e) run(z -> 1);\n}';
    const written = (name: string) => javaLocalWrittenAt(scanJavaLambdas(text.split('\n')), name, 1, text.length);
    expect(['as', 'bs', 'n', 'x', 'c', 'd'].map(written)).toEqual(['List<A>', 'java.util.Set<Map<K, V>>', 'int...', undefined, 'var', 'Foo[]']);
  });

  it('costs in proportion to the size of the file', () => {
    const lines = (n: number) => ['run(app -> {', ...Array.from({ length: n }, (_, i) => `  xs.stream().filter(v -> v.a(${i})).forEach(v -> app.b(v));`), '});'];
    const time = (n: number) => { const from = performance.now(); scanJavaLambdas(lines(n)); return performance.now() - from; };
    time(2_000);
    expect(time(40_000)).toBeLessThan(3_000);
  });
});
