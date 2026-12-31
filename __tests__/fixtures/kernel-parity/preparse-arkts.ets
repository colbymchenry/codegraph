// ArkTS takes TypeScript's pre-parse hook under its own id: `export type *`
// blanked where a statement starts (and its re-exports read as written), and
// variance annotations blanked in a declaration's type parameters, beside
// ArkUI's own shapes.
import router from '@ohos.router';
import { TodoItem } from '../model/TodoStore';
export type * from './types';
export type * as Shapes from "./shapes";
export { Palette, type Tone } from './Palette'; export type * from './tones';
export * from './colors';
// export type * from './in-a-comment';
const s = 'export type * from "./in-a-string"';

export interface Effect<out A, in E = never, in out R = unknown> {
  run(e: E): A;
}

export declare abstract class Box<in T, const out U> {
  put(t: T): void;
}

type Sink<const in T> = (t: T) => void;
function last<in out T>(xs: T[]): T { return xs[xs.length - 1]; }

@Extend(Text)
function titleStyle(size: number) {
  .fontSize(size)
  .fontWeight(FontWeight.Bold)
}

@Component
struct TodoRow<in T> {
  @Prop item: TodoItem = new TodoItem('');
  @State count: number = 0;

  build() {
    Row() {
      Text(this.item.title).titleStyle(16)
      Button('Open').onClick(() => {
        router.pushUrl({ url: 'pages/Detail' });
        this.count++;
      })
    }
  }
}

// Prose that looks like a list: (a, in turn, out of reach)
function prose(a: number, b: number) { return a < b ? f(a, inner) : g(b, outer); }
