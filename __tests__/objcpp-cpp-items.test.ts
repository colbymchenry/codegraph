/**
 * The C++ in an Objective-C++ file is read as C++ (#3505).
 *
 * A `.mm` file is read with the Objective-C grammar, which has no C++ in it.
 * A C++ definition there was whatever error recovery made of it: `int
 * Counter::increment() { … }` a function `increment` with no owner, a
 * `namespace` or a class a function named after its keyword or its base, and
 * a brace initializer in a body (`Block<int, 2> b{1, 2};`) a block that took
 * the function's closing `}`, so every definition after it was read as nested
 * in that function and the call to it was lost.
 *
 * Now the declarations written outside `@interface` / `@implementation` /
 * `@protocol` blocks are told apart by their text, and the ones written in
 * C++ are read with the C++ grammar: the same symbols and links the same
 * lines give in a `.cpp` file. Everything else is read with the Objective-C
 * grammar as before, and a message send inside a C++ function is still that
 * function's call.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { splitObjcpp, withoutObjcppItems } from '../src/extraction/languages/objcpp';

/** The issue's file, as reported. */
const ISSUE = `template <class T, int N> struct Block { T values[N]; };
struct Counter { int increment(); };
int prepare() { Block<int, 2> b{1, 2}; return b.values[1]; }
int Counter::increment() { return 1; }
int poll(Counter* c) { return c->increment(); }
`;

/** The issue's note: the same with the body of \`prepare\` in an \`@autoreleasepool\`. */
const POOLED = `template <class T, int N> struct Block { T values[N]; };
struct Counter { int increment(); };
int prepare() { @autoreleasepool { Block<int, 2> b{1, 2}; return b.values[1]; } }
int Counter::increment() { return 1; }
int poll(Counter* c) { return c->increment(); }
`;

/** C++ and Objective-C side by side: a namespace, a class, out-of-line methods, and message sends in C++. */
const MIXED = `#import <Foundation/Foundation.h>
#include <vector>

@interface Greeter : NSObject
- (NSString *)greet:(NSString *)name;
+ (instancetype)shared;
@end

namespace app {

struct Point { int x; int y; };

class Tracker {
 public:
  explicit Tracker(int start);
  int bump();
  int total() const { return total_; }
 private:
  int total_;
};

Tracker::Tracker(int start) : total_{start} {}

int Tracker::bump() {
  Point p{1, 2};
  total_ += p.x;
  return total_;
}

static NSString *describe(Tracker *tracker) {
  NSString *name = [[Greeter shared] greet:@"tracker"];
  std::vector<int> seen{tracker->bump(), tracker->total()};
  return [name stringByAppendingFormat:@"%d", seen.front()];
}

}  // namespace app

@implementation Greeter
+ (instancetype)shared {
  static Greeter *g;
  return g;
}
- (NSString *)greet:(NSString *)name {
  return [@"hello " stringByAppendingString:name];
}
- (int)run:(app::Tracker *)tracker {
  return after(tracker);
}
@end

int after(app::Tracker *t) { return t->bump(); }
`;

/** What only Objective-C writes, inside C++ functions: none of it may cut a function short. */
const SYNTAX = `#import <Foundation/Foundation.h>
#include <string>

@interface Logger : NSObject
+ (void)log:(NSString *)line;
- (NSArray *)lines;
@end

@implementation Logger
+ (void)log:(NSString *)line {
}
- (NSArray *)lines {
  return nil;
}
@end

static int helper(int value) { return value + 1; }

static void later(const std::string &name) {
  dispatch_async(dispatch_get_main_queue(), ^{
    helper(1);
    [Logger log:@(name.c_str())];
  });
}

static int walk(Logger *logger, const std::string &prefix) {
  int count = 0;
  for (NSString *line in [logger lines]) {
    @try {
      count += helper((int)line.length);
    } @catch (NSException *error) {
      [Logger log:error.reason];
    } @finally {
      count++;
    }
  }
  @synchronized (logger) {
    SEL selector = @selector(lines);
    NSDictionary *seen = @{ @"count" : @(count), @"all" : @[ @1, @2 ] };
    __weak typeof(logger) weak = logger;
    count += helper((int)seen.count) + (weak != nil && [logger respondsToSelector:selector]);
  }
  return count;
}

static std::string last() { return std::string("end"); }
`;

/** What the C++ grammar has no symbol for stays with the Objective-C one, and a \`using\` names nothing. */
const CONSTANTS = `#import <Foundation/Foundation.h>
#include <string>

using namespace std;
using std::string;
class Later;

constexpr NSInteger kLimit = 3;
static NSString *const kName = @"name";
static int kCount = 0;

static std::string title() { return std::string("t"); }
`;

/** A plain C function beside C++ ones keeps its Objective-C reading. */
const BESIDE = `#import <Foundation/Foundation.h>
#include <string>

@interface Store : NSObject
- (id)objectForKey:(NSString *)key;
@end

@implementation Store
- (id)objectForKey:(NSString *)key {
  return nil;
}
@end

static id lookup(Store *store, NSString *key) {
  return [store objectForKey:key];
}

static std::string spell(const std::string &word) { return word; }

static id both(Store *store) {
  return lookup(store, @(spell("k").c_str()));
}
`;

/** No C++ at all: the file is read as a \`.m\` file is. */
const OBJC_ONLY = `#import <Foundation/Foundation.h>

@interface Plain : NSObject
- (int)size;
@end

static int twice(int value) { return value * 2; }

@implementation Plain
- (int)size {
  return twice(2);
}
- (NSString *)name {
  return [NSString stringWithFormat:@"%d", [self size]];
}
@end

int total(Plain *plain) { return [plain size] + twice(1); }
`;

/** One method's C++ makes the parser give the whole @implementation up; its other methods are still the class's. */
const BROKEN = `#import <Foundation/Foundation.h>

@interface Holder : NSObject
- (int)count;
@end

@implementation Holder

- (int)count {
  return [self bonus] + 1;
}

- (void)finalize:(int)mask
{
  if (mask & 1) {
    const auto &props = static_cast<const app::Props &>(*_props);
    for (const auto &item : props.items) {
      [self use:item.name];
    }
  }
}

- (int)bonus {
  return 2;
}

@end
`;

/** Conditional compilation around and inside C++ items. */
const CONDITIONAL = `#import <Foundation/Foundation.h>
#include <string>

#if DEBUG
static std::string mode() { return std::string("debug"); }
#else
static std::string mode() { return std::string("release"); }
#endif

static std::string pick(bool flag) {
#if DEBUG
  if (flag) { return mode(); }
#endif
  return std::string("none");
}

#if DEBUG
static int split(int a) {
#else
static int split(int a, int b = std::max(1, 2)) {
#endif
  return a;
}

static std::string tail() { return pick(true); }
`;

describe.each(['default', 'wasm'])('C++ in an Objective-C++ file (%s)', (backend) => {
  const roots: string[] = [];
  const graphs = new Map<string, CodeGraph>();
  let kernel: string | undefined;

  async function project(name: string, files: Record<string, string>): Promise<void> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-objcpp-'));
    roots.push(root);
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    graphs.set(name, await CodeGraph.init(root, { index: true }));
  }

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    await project('issue.mm', { 'repro.mm': ISSUE });
    await project('issue.cpp', { 'repro.cpp': ISSUE });
    await project('issue.crlf', { 'repro.mm': ISSUE.replace(/\n/g, '\r\n') });
    await project('pooled', { 'repro.mm': POOLED });
    await project('mixed', { 'Mixed.mm': MIXED });
    await project('syntax', { 'Syntax.mm': SYNTAX });
    await project('constants', { 'Constants.mm': CONSTANTS });
    await project('beside', { 'Beside.mm': BESIDE });
    await project('plain.mm', { 'Plain.mm': OBJC_ONLY });
    await project('plain.m', { 'Plain.m': OBJC_ONLY });
    await project('broken.mm', { 'Holder.mm': BROKEN });
    await project('broken.m', { 'Holder.m': BROKEN });
    await project('conditional', { 'Conditional.mm': CONDITIONAL });
  }, 120_000);

  afterAll(() => {
    for (const cg of graphs.values()) cg.close();
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /** A file's symbols: "kind qualified-name first-last line", in the file's order. */
  function symbols(name: string, file: string): string[] {
    return graphs
      .get(name)!
      .getNodesInFile(file)
      .filter((n) => n.kind !== 'file' && n.kind !== 'import')
      .sort((a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn)
      .map((n) => `${n.kind} ${n.qualifiedName} ${n.startLine}-${n.endLine}`);
  }

  /** What a file's symbols call, reference and instantiate: "from -kind-> to", sorted. */
  function links(name: string, file: string): string[] {
    const cg = graphs.get(name)!;
    const out: string[] = [];
    for (const from of cg.getNodesInFile(file)) {
      if (from.kind === 'file' || from.kind === 'import') continue;
      for (const edge of cg.getOutgoingEdges(from.id)) {
        if (edge.kind === 'contains') continue;
        out.push(`${from.qualifiedName} -${edge.kind}-> ${cg.getNode(edge.target)!.qualifiedName}`);
      }
    }
    return [...new Set(out)].sort();
  }

  /** The language each named symbol of a file was read as. */
  function languages(name: string, file: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const n of graphs.get(name)!.getNodesInFile(file)) {
      if (n.kind !== 'file' && n.kind !== 'import') out[n.qualifiedName] = n.language;
    }
    return out;
  }

  describe("the issue's file", () => {
    it('gives the symbols and the links the same lines give as C++', () => {
      expect(symbols('issue.mm', 'repro.mm')).toEqual(symbols('issue.cpp', 'repro.cpp'));
      expect(links('issue.mm', 'repro.mm')).toEqual(links('issue.cpp', 'repro.cpp'));
    });

    it('keeps the method its class and its caller, and the function before it its own lines', () => {
      expect(symbols('issue.mm', 'repro.mm')).toEqual([
        'struct Block 1-1',
        'struct Counter 2-2',
        'function prepare 3-3',
        'method Counter::increment 4-4',
        'function poll 5-5',
      ]);
      expect(links('issue.mm', 'repro.mm')).toContain('poll -calls-> Counter::increment');
    });

    it('reads it the same with Windows line endings', () => {
      expect(symbols('issue.crlf', 'repro.mm')).toEqual(symbols('issue.cpp', 'repro.cpp'));
      expect(links('issue.crlf', 'repro.mm')).toEqual(links('issue.cpp', 'repro.cpp'));
    });

    it('reads it the same with the body in an @autoreleasepool', () => {
      expect(symbols('pooled', 'repro.mm')).toEqual(symbols('issue.cpp', 'repro.cpp'));
      expect(links('pooled', 'repro.mm')).toEqual(links('issue.cpp', 'repro.cpp'));
    });
  });

  describe('C++ and Objective-C in one file', () => {
    it('reads a namespace, a class and its out-of-line methods as C++, and the Objective-C class as before', () => {
      expect(symbols('mixed', 'Mixed.mm')).toEqual([
        'class Greeter 4-7',
        'struct app::Point 11-11',
        'class app::Tracker 13-20',
        'method app::Tracker::Tracker 15-15',
        'method app::Tracker::total 17-17',
        'method app::Tracker::Tracker 22-22',
        'method app::Tracker::bump 24-28',
        'function app::describe 30-34',
        'method Greeter::shared 39-42',
        'method Greeter::greet: 43-45',
        'method Greeter::run: 46-48',
        'function after 51-51',
      ]);
    });

    it('says which language each symbol is in', () => {
      const lang = languages('mixed', 'Mixed.mm');
      expect(lang['app::Tracker::bump']).toBe('cpp');
      expect(lang['app::describe']).toBe('cpp');
      expect(lang['after']).toBe('cpp');
      expect(lang['Greeter']).toBe('objc');
      expect(lang['Greeter::greet:']).toBe('objc');
    });

    it('keeps the message sends of a C++ function among its calls, beside its C++ calls', () => {
      const all = links('mixed', 'Mixed.mm');
      expect(all.filter((l) => l.startsWith('app::describe '))).toEqual([
        'app::describe -calls-> Greeter::greet:',
        'app::describe -calls-> Greeter::shared',
        'app::describe -calls-> app::Tracker::bump',
        'app::describe -calls-> app::Tracker::total',
        'app::describe -references-> Greeter',
      ]);
    });

    it('links an Objective-C method to the C++ function it calls, and a function after the @implementation to a method', () => {
      const all = links('mixed', 'Mixed.mm');
      expect(all).toContain('Greeter::run: -calls-> after');
      expect(all).toContain('after -calls-> app::Tracker::bump');
      expect(all).toContain('app::Tracker::bump -instantiates-> app::Point');
    });
  });

  describe('Objective-C syntax inside a C++ function', () => {
    it('ends each function at its own brace', () => {
      expect(symbols('syntax', 'Syntax.mm')).toEqual([
        'class Logger 4-7',
        'method Logger::log: 10-11',
        'method Logger::lines 12-14',
        'function helper 17-17',
        'function later 19-24',
        'function walk 26-44',
        'function last 46-46',
      ]);
    });

    it('keeps what a block, a loop over a collection and a @try call', () => {
      const all = links('syntax', 'Syntax.mm');
      expect(all).toContain('later -calls-> helper');
      expect(all).toContain('later -calls-> Logger::log:');
      expect(all).toContain('walk -calls-> helper');
      expect(all).toContain('walk -calls-> Logger::lines');
      expect(all).toContain('walk -calls-> Logger::log:');
    });
  });

  describe('what C++ has no symbol for', () => {
    it('leaves a file-scope constant where the Objective-C grammar finds it', () => {
      expect(symbols('constants', 'Constants.mm')).toEqual([
        'variable kLimit 8-8',
        'variable kName 9-9',
        'variable kCount 10-10',
        'function title 12-12',
      ]);
      // Before, `using namespace std;` was a variable named `namespace`, and `class Later;` one named `Later`.
      expect(symbols('constants', 'Constants.mm').some((s) => /namespace|string|Later/.test(s))).toBe(false);
    });

    it('reads a plain C function as before and the C++ one beside it as C++', () => {
      expect(symbols('beside', 'Beside.mm')).toEqual([
        'class Store 4-6',
        'method Store::objectForKey: 9-11',
        'function lookup 14-16',
        'function spell 18-18',
        'function both 20-22',
      ]);
      const lang = languages('beside', 'Beside.mm');
      expect(lang['lookup']).toBe('objc');
      expect(lang['spell']).toBe('cpp');
      expect(links('beside', 'Beside.mm')).toEqual([
        'both -calls-> lookup',
        'both -calls-> spell',
        'lookup -calls-> Store::objectForKey:',
      ]);
    });
  });

  describe('a file with no C++ in it', () => {
    it('is read as the same file named .m is', () => {
      expect(symbols('plain.mm', 'Plain.mm')).toEqual(symbols('plain.m', 'Plain.m'));
      expect(links('plain.mm', 'Plain.mm')).toEqual(links('plain.m', 'Plain.m'));
      expect(Object.values(languages('plain.mm', 'Plain.mm')).every((l) => l === 'objc')).toBe(true);
    });
  });

  describe('an @implementation the parser gives up on', () => {
    it("still gives its methods to the class in an Objective-C++ file", () => {
      expect(symbols('broken.mm', 'Holder.mm')).toContain('method Holder::count 9-11');
      expect(symbols('broken.mm', 'Holder.mm')).not.toContain('function count 9-11');
    });

    it('leaves a .m file as it was read', () => {
      expect(symbols('broken.m', 'Holder.m')).toContain('function count 9-11');
    });
  });

  describe('conditional compilation', () => {
    it('reads each branch of an #if around whole functions, and an #if inside one', () => {
      const all = symbols('conditional', 'Conditional.mm');
      expect(all).toContain('function mode 5-5');
      expect(all).toContain('function mode 7-7');
      expect(all).toContain('function pick 10-15');
      expect(all).toContain('function tail 25-25');
      expect(links('conditional', 'Conditional.mm')).toContain('tail -calls-> pick');
    });

    it('leaves a function whose head an #if splits to the Objective-C grammar, without losing what follows', () => {
      const lang = languages('conditional', 'Conditional.mm');
      expect(lang['tail']).toBe('cpp');
      expect(lang['pick']).toBe('cpp');
      // The split head is not C++'s to read: whatever the Objective-C grammar makes of it, it made before.
      expect(lang['split'] ?? 'objc').toBe('objc');
    });
  });

  it('reads a C++ method added to the file on the next sync', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-objcpp-sync-'));
    roots.push(root);
    fs.writeFileSync(path.join(root, 'repro.mm'), ISSUE);
    const cg = await CodeGraph.init(root, { index: true });
    graphs.set('sync', cg);
    fs.writeFileSync(path.join(root, 'repro.mm'), `${ISSUE}int Counter::reset() { return 0; }\nint again(Counter* c) { return c->reset(); }\n`);
    await cg.sync();
    expect(symbols('sync', 'repro.mm')).toContain('method Counter::reset 6-6');
    expect(links('sync', 'repro.mm')).toContain('again -calls-> Counter::reset');
  });
});

describe('splitting an Objective-C++ file', () => {
  it('has nothing to split in a file with no C++', () => {
    expect(splitObjcpp(OBJC_ONLY)).toBeNull();
    expect(splitObjcpp('#import <Foundation/Foundation.h>\nusing namespace std;\nclass Later;\n')).toBeNull();
  });

  /** Each part is the file's length and breaks its lines where the file does. */
  function expectSameShape(source: string): void {
    const parts = splitObjcpp(source)!;
    expect(parts).not.toBeNull();
    const newlines = (text: string): number[] => [...text].flatMap((ch, k) => (ch === '\n' ? [k] : []));
    for (const part of [parts.cpp, withoutObjcppItems(source, parts.items), parts.sends ?? source]) {
      expect(part.length).toBe(source.length);
      expect(newlines(part)).toEqual(newlines(source));
    }
  }

  it('keeps every offset and every line of the file in each part', () => {
    for (const source of [ISSUE, POOLED, MIXED, SYNTAX, CONSTANTS, BESIDE, CONDITIONAL]) expectSameShape(source);
  });

  it('keeps a line break written right after a `[` or a `^`, and a carriage return', () => {
    expectSameShape(`#include <string>
static std::string name(id thing) {
  id made = [
    thing description];
  void (^done)(void) = ^
    void (void) { };
  done();
  return std::string([made UTF8String]);
}
`);
    expectSameShape(ISSUE.replace(/\n/g, '\r\n'));
    expectSameShape(SYNTAX.replace(/\n/g, '\r\n'));
  });

  it('gives each character of the file to one grammar only', () => {
    const parts = splitObjcpp(MIXED)!;
    const objc = withoutObjcppItems(MIXED, parts.items);
    for (let k = 0; k < MIXED.length; k++) {
      const inCpp = parts.items.some((item) => k >= item.start && k < item.end);
      if (inCpp) expect(objc[k] === ' ' || objc[k] === '\n' || objc[k] === ';').toBe(true);
      else expect(parts.cpp[k] === ' ' || parts.cpp[k] === '\n').toBe(true);
    }
  });

  it('takes what Objective-C calls by a C++ keyword for what it is', () => {
    // `[Foo new]`, `[self class]`, `x.class`, `[db delete:row]` and an `id operator` are no C++.
    const source = `#import <Foundation/Foundation.h>
static id make(id db, id row) {
  id made = [NSObject new];
  Class cls = [made class];
  NSString *operator = NSStringFromClass(made.class);
  [db delete:row];
  return [cls new];
}
`;
    expect(splitObjcpp(source)).toBeNull();
  });

  it('rewrites what only Objective-C writes to the same length, and a message send whole', () => {
    const parts = splitObjcpp(SYNTAX)!;
    // A block is a lambda, a loop over a collection a range-for, `typeof(x)` an `auto`.
    expect(parts.cpp).toContain('dispatch_async(dispatch_get_main_queue(),[]{');
    expect(parts.cpp).toContain('for (NSString *line :  (0           )) {');
    expect(parts.cpp).toContain('     try {');
    expect(parts.cpp).toContain('}  catch (NSException *error) {');
    expect(parts.cpp).toContain('  if            (logger) {');
    expect(parts.cpp).toContain('auto           weak = logger;');
    expect(parts.cpp).toContain('SEL selector = (0             );');
    expect(parts.cpp).not.toMatch(/@|\^|\[Logger|\[logger/);
    // The sends, each a statement of its own, and nothing else of the functions.
    expect(parts.sends).toContain('[logger lines];');
    expect(parts.sends).toContain('[Logger log:error.reason];');
    expect(parts.sends).toContain('[logger respondsToSelector:selector];');
    expect(parts.sends).not.toMatch(/helper|walk|count \+=/);
  });

  /** A file of about `bytes`: C++ functions in a namespace, each with a brace initializer and two message sends. */
  function bigFile(bytes: number): { text: string; functions: number } {
    const parts = ['#import <Foundation/Foundation.h>\n#include <vector>\n\nnamespace app {\n'];
    let functions = 0;
    for (let size = 0; size < bytes; functions++) {
      const text = `static NSString *label${functions}(const std::string &name, int count) {\n  std::vector<int> seen{count, ${functions}};\n  NSString *text = [NSString stringWithUTF8String:name.c_str()];\n  return [text stringByAppendingFormat:@"%d", seen.front()];\n}\n\n`;
      parts.push(text);
      size += text.length;
    }
    parts.push('}\n');
    return { text: parts.join(''), functions };
  }

  it('takes a file of sixteen thousand items in the time its size asks for', () => {
    const time = (source: string): number => {
      let best = Infinity;
      for (let round = 0; round < 3; round++) {
        const started = performance.now();
        expect(splitObjcpp(source)!.items.length).toBeGreaterThan(1000);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    const small = time(bigFile(1024 * 1024).text);
    const large = time(bigFile(4 * 1024 * 1024).text);
    // Four times the size is about four times the time; the square would be sixteen.
    expect(large).toBeLessThan(Math.max(small * 8, 3000));
  }, 120_000);

  it('indexes a megabyte of such functions in seconds, each one a C++ function of its namespace', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-objcpp-big-'));
    const { text, functions } = bigFile(1024 * 1024);
    fs.writeFileSync(path.join(root, 'Big.mm'), text);
    const started = Date.now();
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const took = Date.now() - started;
      const found = cg.getNodesInFile('Big.mm').filter((n) => n.kind === 'function');
      expect(found).toHaveLength(functions);
      expect(found.every((n) => n.language === 'cpp' && n.qualifiedName === `app::${n.name}`)).toBe(true);
      // Generous for a loaded machine: it takes about two seconds, and the same file took minutes at four megabytes.
      expect(took).toBeLessThan(60_000);
    } finally {
      cg.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 240_000);
});
