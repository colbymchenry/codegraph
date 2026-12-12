// Reserved words as JSX names (`renameReservedJsxNames`), and the texts the
// reading must pass over without renaming: strings, comments, templates,
// regular expressions, JSX text, comparisons and shifts.
import { helper, onPick } from './helper';
import * as Icons from './icons';
const path = require('./path');

// A reserved word in text the graph stores: a constant's value.
export const banner = <div class="banner" for="x">hi</div>;
export const fragment = <><label for="name" class={helper('l')} /></>;

export class Shell extends Component {
  static default = <Icons.default class="static" />;
  render() {
    return <this.props.as class="shell" new {...this.props}><Icons.default />{helper(this.props.label)}</this.props.as>;
  }
  for(list) {
    return list.map((item) => <li key={item.id} class={item.c} in={item.in} do="x">{item.text}</li>);
  }
}

export function Title({ label }) {
  const text = helper(label);
  return <div class="title" onClick={onPick} data-for="a" aria-in="b">{text}</div>;
}

export const Fancy = () => <label for="name">{helper('a')}</label>;

export function Other() {
  return <Title label="x" default />;
}

// Nothing to rename: the words as JavaScript's own, and in text.
export const options = { class: 'a', for: 'b', default: helper('d'), new: 1 };
export const html = '<div class="x"></div><label for="y"></label>';
export const page = (name) => `<div class="page" for="${helper(name)}">${<b class="in-template" />}</div>`;
// <div class="x" />
/* <label for="y" /> */
export const re = /<div class="x"><\/div>/g;
export const half = (a, b) => (a + b) / 2;
export const less = (a, b) => a < b && b <c;
export const mask = (bits) => 1 << bits;
export const after = (mod) => mod.default < 3 ? "</" : '/>';
export const escaped = "a \"quoted\" \\ string", other = 'it\'s', run = "one \
two";
export function* gen() { yield <i class="yielded" />; }
export const keep_$ = helper('k');

export default <section class="end" for="z">{Fancy()}</section>;
