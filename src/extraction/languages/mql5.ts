/**
 * MQL5 (MetaTrader 5) source, read with the C++ grammar.
 *
 * MQL5 is C++ in all but a few places: classes, templates, operators, enums,
 * out-of-class method bodies and the preprocessor are spelled as C++ spells
 * them. `normalizeMql5Source` rewrites those few places into C++ of the same
 * length before C++'s own pre-parse passes run, so every offset, line and
 * column in the graph is the file's own.
 *
 * Gated by extension, never by content: `input`, `interface` and `export` are
 * ordinary identifiers in a C++ file.
 */

const MQL5_FILE = /\.(?:mq5|mqh)$/i;

/** Whether `filePath` is an MQL5 program (`.mq5`) or header (`.mqh`). */
export function isMql5File(filePath: string | undefined): boolean {
  return filePath !== undefined && MQL5_FILE.test(filePath);
}

/** Whether `filePath` is an MQL5 program, which the terminal runs on its own: an expert, indicator, script, service or library. */
export function isMql5Program(filePath: string): boolean {
  return /\.mq5$/i.test(filePath);
}

/**
 * What the rewrite reads, in one pass. Comments, literals and `#define`s (whose
 * bodies the grammar keeps as text) are only stepped over, so nothing inside
 * one is taken for code; an unterminated comment runs to the end of the file,
 * as the compiler reads it, which also keeps the scan linear.
 */
const MQL5_TOKEN = new RegExp(
  [
    String.raw`\/\/[^\n]*`,
    String.raw`\/\*[\s\S]*?(?:\*\/|(?![\s\S]))`,
    String.raw`#[ \t]*define\b(?:[^\\\n]|\\\r?\n|\\)*`,
    // `#include <Trade\Trade.mqh>`: before the string alternative, which would take a quoted path.
    String.raw`#[ \t]*include[ \t]*(?:<[^>\r\n]*>|"[^"\r\n]*")`,
    // `D'2024.01.31 12:00'` and `C'255,128,0'`: datetime and color literals.
    String.raw`\b[DC]'[^'\r\n]*'`,
    String.raw`"(?:[^"\\\r\n]|\\[\s\S])*"?`,
    String.raw`'(?:[^'\\\r\n]|\\[\s\S])*'?`,
    // `input group "Risk"`: a heading in the parameters dialog, no declaration.
    String.raw`\bs?input[ \t]+group[ \t]*"(?:[^"\\\r\n]|\\.)*"`,
    // `input int Period = 14;`
    String.raw`\bs?input(?=\s+[A-Za-z_])`,
    String.raw`\binterface(?=\s+[A-Za-z_]\w*\s*[:{;])`,
    // `double Calc(int n) export {`
    String.raw`\bexport(?=\s*[{;])`,
    // `struct Header pack(4) {`
    String.raw`\bpack[ \t]*\([ \t]*\w*[ \t]*\)(?=\s*[:{])`,
    // `void CTrade::CTrade(void)`: a constructor or destructor may name `void` as its type.
    String.raw`\bvoid(?=\s+(\w+)\s*::\s*~?\1\s*\()`,
    // `static void CKNN::Alloc(CModel &m);`: a prototype in the class it names.
    String.raw`\bstatic[ \t]+\w+[ \t*&]+\w+::(?=\w+[ \t]*\([^(){};]*\)[ \t]*(?:const[ \t]*)?;)`,
    // `int Type(void) override const`, which C++ writes the other way round.
    String.raw`\boverride\s+const\b`,
    // The standard library's event maps (<Controls\Defines.mqh>).
    String.raw`\bEVENT_MAP_(?:BEGIN|END)\(\w+\)`,
    String.raw`\bON_(?:(?:NAMED_|INDEXED_)?EVENT|EVENT_PTR|EXTERNAL_EVENT|NO_ID_EVENT)\([^()\r\n]*,[ \t]*\w+[ \t]*\)`,
  ].join('|'),
  'g'
);

const blank = (text: string): string => ' '.repeat(text.length);

/**
 * One line of an event map, as the method it expands to. The standard
 * library's dialogs route every control event through these macros:
 *
 *   EVENT_MAP_BEGIN(CPanel)                  bool CPanel::OnEvent(){
 *      ON_EVENT(ON_CLICK,m_close,OnClose)                       OnClose();
 *   EVENT_MAP_END(CAppDialog)                CAppDialog::OnEvent();}
 *
 * Read as written, the map has no function to belong to, so `OnEvent` is
 * missing and no handler has a caller.
 */
function expandEventMapLine(macro: string): string {
  const name = /(\w+)[ \t]*\)$/.exec(macro)![1]!;
  if (macro.startsWith('EVENT_MAP_BEGIN')) return `bool ${name}::OnEvent(){`;
  if (macro.startsWith('EVENT_MAP_END')) return `${name}::OnEvent();}`.padEnd(macro.length);
  // The handler is the last argument; `ON_…(` leaves room for its `();`.
  return `${name}();`.padStart(macro.length);
}

/**
 * Rewrite MQL5-only syntax as C++ of the same length:
 *
 *  - `input` / `sinput` before a declaration, `export` after a function's head
 *    and `pack(n)` after a struct's name are blanked, and so is a whole
 *    `input group "…"` line, which declares nothing;
 *  - a datetime or color literal, `D'2024.01.31'`, becomes the string
 *    ` "2024.01.31"`, which keeps its text readable in a signature;
 *  - `interface` becomes `struct`, whose members are public as an interface's
 *    are (C++'s COM `interface` is read the same way);
 *  - the `void` a constructor's or destructor's definition may start with is
 *    blanked, and `override const` becomes `const override`;
 *  - a static method's prototype loses the name of the class it is already in;
 *  - an event map becomes the `OnEvent` method it expands to;
 *  - an include path's `\` becomes `/`, the separator every path in the index
 *    is written with.
 */
export function normalizeMql5Source(source: string): string {
  return source.replace(MQL5_TOKEN, (token) => {
    switch (token.charCodeAt(0)) {
      case 0x2f: // / (a comment)
      case 0x22: // "
      case 0x27: // '
        return token;
      case 0x23: // #include, #define
        return /^#[ \t]*include/.test(token) ? token.replace(/\\/g, '/') : token;
      case 0x45: // EVENT_MAP_…
      case 0x4f: // ON_…
        return expandEventMapLine(token);
      case 0x43: // C'…'
      case 0x44: // D'…'
        return ` "${token.slice(2, -1)}"`;
      default:
        if (token === 'interface') return 'struct   ';
        if (token.startsWith('static')) return token.replace(/\w+::$/, blank);
        if (token.startsWith('override')) return `const${token.slice(8, -5)}override`;
        return blank(token);
    }
  });
}
