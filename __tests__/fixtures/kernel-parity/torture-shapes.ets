import { Lib, ns } from './lib';

/* 😀 é — wide characters before every column below */
@Component
struct Shapes {
  @State /* between */ @Watch('onV') v: number = 0;
  @ns.Prop wrapped: string = 'x';
  @Link @ns.Track('a') @Require both: boolean;

  @Builder
  // a comment breaks the run of decorators before the method
  noted() {}

  @Lib.Builder(1)
  libRow() {
    Text('lib')
  }

  @Lib.Builder
  libRow2() {}

  build() {
    Column() {
      Row() {
        Text('a')
      }
      .onClick(this.pick)
      .width(10)
      this.onPick(this.pick)
      this.label('é😀')
      Stack() {
        Text('b')
      }.alignContent(Alignment.Top).onClick(this.pick)
      Flex() {
        Text('c')
      }.onTouch(this.pick, this.other).onHover((on: boolean) => this.pick())
      Button('d').onClick(this['pick']).onFocus(that.pick).onBlur(this.pick.bind(this))
      ns.Card() {
        Text('e')
      }.cardWidth(1)
      Lib.make().attr(2)
    }.alignItems(HorizontalAlign.Start)
  }

  pick() {}

  other() {}

  onV() {}
}

@Extend(Column)
function colStyle() {
  .alignItems(HorizontalAlign.Start)
  .onClick(this.pick)
}

@AnimatableExtend(Text)
function animatableFontSize(size: number) {
  .fontSize(size)
}

@Styles function inlineStyles() {
  .width(1)
}

@Builder
export function exportedBuilder(label: string) {
  Text(label)
}

@Concurrent
async function worker(n: number): Promise<number> {
  return n;
}

function plain() {
  Column.alignItems(1);
  Row().height(2).onAppear(this.ready);
  load().then(done).catch(fail);
  new Builder().build();
}

@Entry
@Component
export struct Entryé {
  @State count: number = 0;

  build() {
    Shapes()
  }
}
