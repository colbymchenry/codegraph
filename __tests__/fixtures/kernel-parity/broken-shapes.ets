import { router } from '@kit.ArkUI';
import { TodoItem } from '../model/TodoItem';

@Extend(Text)
function title(size: number) {
  .fontSize(size)
  .fontWeight(FontWeight.Bold)
}

@Entry
@Component
struct Index {
  @State count: number = 0;
  @State items: TodoItem[] = [];
  @

  aboutToAppear() {
    this.load(;
  }

  load() {
    fetchItems().then((items) => { this.items = items; });
  }

  onTap() {
    router.pushUrl({ url: 'pages/Detail' });
  }

  build() {
    Column({ space: 8 }) {
      Text('Count: ' + this.count)
        .title(16)
        .onClick(this.onTap)
      Button('Add').onClick(() => { this.count++; }
      ForEach(this.items, (item: TodoItem) => {
        TodoRow({ item: item })
      })
    }
    .width('100%')
  }
}

@Component
struct TodoRow {
  @Prop item: TodoItem;
  build() {
    Row() {
      Text(this.item.name).onClick(this.)
    }
  }
}
