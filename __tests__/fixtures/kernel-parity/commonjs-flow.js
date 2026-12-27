/**
 * @flow strict
 */
// A Flow file that requires: TypeScript's hook blanks Flow's own syntax, and
// the references are read from the text it wrote, as the reference reads
// them. A unit Flow blanks inside a specifier changes the name.
const React = require('react');
const View = require('./View');
const Exact = require('./a{|b');
const Spread = require("./c...}");
const Maybe = require('./maybe');

type Props = {| title: ?string, ...|};
export type Opaque = { a: number, ... };

function render(props: Props): ?React.Node {
  return View.make(props.title, Exact, Spread, Maybe);
}

module.exports = { render };
