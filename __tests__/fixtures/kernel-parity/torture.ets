import router from '@ohos.router';
import { TodoItem, TodoStore } from '../model/TodoStore';
import * as Theme from './Theme';
export { Palette } from './Palette';

/** Shared padding for cards. */
const CARD_PADDING: number = 12;
const DEFAULT_TITLE = 'Todos';

/**
 * A reusable text style.
 */
@Extend(Text)
function titleStyle(size: number) {
  .fontSize(size)
  .fontWeight(FontWeight.Bold)
  .fontColor(Theme.PRIMARY)
}

@Styles
function cardStyle() {
  .padding(CARD_PADDING)
  .borderRadius(8)
  .backgroundColor('#fff')
}

@Builder
function EmptyState(message: string) {
  Column() {
    Text(message).titleStyle(14).opacity(0.6)
  }.width('100%')
}

// The row of one item.
@Component
struct TodoRow {
  @Prop item: TodoItem = new TodoItem('');
  @Link done: boolean;
  @StorageLink('theme') theme: string = 'light';
  @Consume('store') store: TodoStore;
  private onToggle: (id: string) => void = () => {};

  aboutToAppear(): void {
    this.store.load();
    console.info(`row ${this.item.id}`);
  }

  @Builder
  label(text: string) {
    Text(text).titleStyle(16)
  }

  toggle() {
    this.done = !this.done;
    this.onToggle(this.item.id);
  }

  build() {
    Row({ space: 8 }) {
      Checkbox({ name: this.item.id }).select(this.done).onChange(this.toggle)
      this.label(this.item.title)
      Blank()
      Button('x').onClick(this.toggle).onTouch((e) => { this.handleTouch(e); })
    }
    .width('100%')
    .cardStyle()
    .onClick(this.toggle)
  }

  handleTouch(e: TouchEvent) {
    router.pushUrl({ url: 'pages/Detail' });
  }
}

@Entry
@Component
struct Index {
  @State todos: TodoItem[] = [];
  @State title: string = DEFAULT_TITLE;
  @Provide('store') store: TodoStore = new TodoStore();
  @Watch('onCount') @State count: number = 0;

  onCount() {
    this.title = `${DEFAULT_TITLE} (${this.count})`;
  }

  add(text: string) {
    this.todos.push(new TodoItem(text));
    this.count = this.todos.length;
  }

  build() {
    Column() {
      Text(this.title).titleStyle(24)
      if (this.todos.length === 0) {
        EmptyState('Nothing yet')
      } else {
        List({ space: 4 }) {
          ForEach(this.todos, (item: TodoItem) => {
            ListItem() {
              TodoRow({ item: item, done: $done })
            }
          }, (item: TodoItem) => item.id)
        }
        .layoutWeight(1)
      }
      Row() {
        TextInput({ placeholder: 'New todo' }).onSubmit((value: string) => this.add(value))
        Button('Add')
          .onClick(this.addFromInput)
      }
    }
    .height('100%')
  }

  addFromInput() {
    this.add('new');
  }
}

@Component
export struct Header {
  @Prop title: string = '';

  build() {
    Row() {
      Text(this.title).fontSize(20)
    }.justifyContent(FlexAlign.Center).cardStyle()
  }
}

@ComponentV2
export default struct Footer {
  @Local note: string = '';
  @Param readonly hint: string = '';

  build() {
    Column() {
      Row() {
        Text(this.note)
      }
      .onClick(this.clear)
      .width('100%')
    }
  }

  clear() {
    this.note = '';
  }
}

export class TodoService {
  private store: TodoStore = new TodoStore();

  async load(): Promise<TodoItem[]> {
    const items: TodoItem[] = await this.store.all();
    return items.filter((i) => !i.done);
  }

  static create(): TodoService {
    return new TodoService();
  }
}

export interface Named {
  name: string;
  rename(next: string): void;
}

export enum Filter {
  All,
  Active = 'active',
}

export type Handler = { run(): void; stop: () => void };
