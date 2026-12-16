// jsx twin of tagged-template-invalid-escape.js.
// A tagged template may contain escapes that are invalid in a string (ES2018,
// "template literal revision"): `\u`/`\x` not followed by hex digits (#3807).
function tag(strings) {
  return strings.raw.join('');
}

export function latex() {
  return String.raw`
  \documentclass{article}
  \usepackage{graphicx}
  \xdefinecolor{brand}{rgb}{0,0,1}
  \begin{document}
  \end{document}
`;
}

export function partial() {
  return tag`\x \xg \x4 \u \u12 \u{} \u{zz} ${latex()} \unicode`;
}

export function valid() {
  return tag`\x41 \u0041 \u{1F600} \n \` \${x}`;
}

// A line continuation next to a bare escape.
export function cont() {
  return tag`a\
b\u\
c`;
}

export function Doc() {
  return <a title={String.raw`\usepackage`}>{tag`\x`}</a>;
}
