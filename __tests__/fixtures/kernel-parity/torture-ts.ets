// Plain TypeScript in an .ets file: every place the reference treats ArkTS
// differently from TypeScript by leaving it out of a language set.
import { helper, makeRunner, track } from './util';
import Store from './store';

const LIMIT_MS = 300;
let counter = 0;

// Parameter defaults are walked for TypeScript only.
export function render(note = buildNote(), { size = measure() } = {}) {
  return note + size;
}

// Owned object literals: TypeScript gives `api::load`, ArkTS does not.
const api = {
  load() { return helper(); },
  save: () => track('save'),
  /** The timeout. */
  timeoutMs: LIMIT_MS,
};

// An exported object of functions: both read its members.
export const handlers = {
  onOpen: () => helper(),
  onClose: function () { track('close'); },
};

window.App = {
  init() { helper(); },
};

module.exports = { run: () => helper() };
exports.getItems = async (req) => helper(req);

function Widget() {}
Widget.prototype.paint = function () { helper(); };
Widget.make = function () { return new Widget(); };

export default {
  name: 'settings',
  fetchUser() { return helper(); },
};

export class Panel {
  #items = [];
  private svc: Store = new Store();
  static defaults = { width: 10, height: 20 };
  onPick = (item = first()) => { this.select(item); };

  constructor(private readonly runner: Runner) {}

  select(item) {
    this.svc.save(item);
    this.#items.push(item);
    this.svc.list[0].refresh();
    this['svc'].reset();
    (this.svc as Store).flush();
    this.svc!.close();
    (await this.svc.fetch()).map((x) => x);
    new Store().open();
    makeRunner().start();
    makeRunner()().go();
    arr[0]();
    (helper)();
    (helper as any)();
    (0, helper)();
    (function () { helper(); })();
    (() => helper())();
    helper<string>(LIMIT_MS);
    a?.b?.c();
    a.b.c.d();
    (a ?? b).map();
    super.toString();
    import('./lazy');
    'x'.toUpperCase();
    [1, 2].concat([3]);
    `t${counter}`.trim();
    (fooé)();
    ( Café )();
    await track(item);
    !helper<boolean>('X');
  }

  register() {
    setTimeout(this.tick, LIMIT_MS);
    emitter.on('change', helper);
    const cb = helper;
    const handle = () => { track('handle'); };
    const memo = useCallback(() => { helper(); }, []);
    const run = Effect.fn('run')(function* () { yield helper(); });
    const opts = { onDone: helper, render };
    return [helper, cb, handle, memo, run, opts];
  }

  tick() {}
}

export const Button = styled.button`
  color: ${(p) => p.color};
`;

export const Fancy = memo(forwardRef((props, ref) => {
  return helper(props, ref);
}));

register(class Local extends Panel {
  run() { helper(); }
});

namespace Shapes {
  export function area(r: number): number { return r * r; }
}

declare function ambient(x: number): void;

export abstract class Base<T> implements Named, Other<T> {
  abstract name(): string;
  protected base: T;
}

@Observed
export class Model extends Base<string> {
  @Track count: number = 0;

  @Log('x')
  name(): string { return 'model'; }
}

const { useGetQuery } = api;
const [first, second] = pair();

export { LIMIT_MS, Widget as W };
export * from './all';
