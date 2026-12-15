export type SourceCase = { name: string; start: number; end: number };

type CaseRule = {
  heading: RegExp;
  annotation?: RegExp;
  end: 'brace' | 'indent' | 'end';
};

// These rules identify common source declarations. Framework discovery at runtime
// can add generated or parameterized cases that have no distinct source range.
const jsCase = /^\s*(?:test|it)(?:\.(?:only|concurrent|serial))*(?:\(\s*)['"]([^'"]+)['"]\s*,/;
const scalaCase = /^\s*(?:test|property|scenario|in|it|specify)\s*\(\s*"([^"]+)"\s*\)\s*\{/;
const goCase = /^\s*func\s+(Test(?:[A-Z_0-9]\w*)?)\s*\(\s*\w+\s+\*(?:testing\.)?T\s*\)/;
const csRegistration = /^\s*\(\s*"(?:[^"\\]|\\.)*"\s*,\s*(\w+)\s*\)/;
const csMethod = /^\s*(?:(?:public|protected|private|internal|static|async|sealed|override|virtual|new)\s+)*(?:void|(?:Value)?Task)\s+(\w+)\s*\(/;
const jvmAnnotation = /^@(?:[\w.]+\.)?(?:Test|ParameterizedTest|RepeatedTest|TestFactory|TestTemplate)\b/;
const rules: Readonly<Record<string, readonly CaseRule[]>> = {
  javascript: [{ heading: jsCase, end: 'brace' }],
  scala: [
    { heading: scalaCase, end: 'brace' },
    { heading: /^\s*"([^"]+)"\s+in\s*\{/, end: 'brace' },
  ],
  python: [{ heading: /^\s*(?:async\s+)?def\s+(test\w+)\s*\(/, end: 'indent' }],
  go: [
    { heading: goCase, end: 'brace' },
    { heading: /^\s*\w+\.Run\(\s*"([^"]+)"\s*,\s*func\s*\(/, end: 'brace' },
  ],
  csharp: [{ heading: csMethod, annotation: /^\[(?:[\w.]+\.)?(?:Fact|Theory|Test|TestCase|TestMethod)(?:Attribute)?\b/, end: 'brace' }],
  java: [{ heading: /^\s*(?:(?:public|protected|private|static|final)\s+)*(?:void|Stream\s*<[^>]+>|Collection\s*<[^>]+>)\s+(\w+)\s*\(/,
    annotation: jvmAnnotation, end: 'brace' }],
  kotlin: [{ heading: /^\s*(?:(?:public|internal|private|suspend)\s+)*fun\s+(?:\x60([^\x60]+)\x60|(\w+))\s*\(/,
    annotation: jvmAnnotation, end: 'brace' }],
  rust: [{ heading: /^\s*(?:async\s+)?fn\s+(\w+)\s*\(/, annotation: /^#\[\s*(?:[\w]+::)*test\b/, end: 'brace' }],
  cpp: [{ heading: /^\s*TEST(?:_F|_P)?\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)/, end: 'brace' }],
  ruby: [
    { heading: /^\s*(?:it|test|specify)\s*(?:\(\s*)?['"]([^'"]+)['"]\s*\)?\s+do\b/, end: 'end' },
    { heading: /^\s*def\s+(test_\w+)\b/, end: 'end' },
  ],
  php: [
    { heading: /^\s*(?:(?:public|protected|final|static)\s+)*function\s+(test\w+)\s*\(/, end: 'brace' },
    { heading: jsCase, end: 'brace' },
  ],
  swift: [
    { heading: /^\s*(?:(?:public|private|internal)\s+)*func\s+(test\w+)\s*\(/, end: 'brace' },
    { heading: /^\s*(?:(?:public|private|internal)\s+)*func\s+(\w+)\s*\(/, annotation: /^@Test\b/, end: 'brace' },
  ],
};

const familyByExtension: Readonly<Record<string, string>> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'javascript', tsx: 'javascript', mts: 'javascript', cts: 'javascript',
  scala: 'scala', py: 'python', go: 'go', cs: 'csharp', java: 'java',
  kt: 'kotlin', kts: 'kotlin', rs: 'rust',
  c: 'cpp', cc: 'cpp', cxx: 'cpp', cpp: 'cpp', h: 'cpp', hh: 'cpp', hpp: 'cpp', hxx: 'cpp',
  rb: 'ruby', php: 'php', swift: 'swift',
};

export function testLanguageFamily(path: string): string | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  return extension && Object.hasOwn(familyByExtension, extension) ? familyByExtension[extension] : undefined;
}

function precedingAnnotation(lines: readonly string[], index: number, pattern: RegExp): number | undefined {
  let start: number | undefined;
  for (let i = index - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!/^(?:@|#?\[)/.test(line)) break;
    if (pattern.test(line)) start = i;
  }
  return start;
}

function bodyEnd(lines: readonly string[], index: number, style: CaseRule['end']): number | undefined {
  const heading = lines[index]!;
  const indent = heading.match(/^\s*/)?.[0] ?? '';
  if (style === 'indent' && /\)\s*(?:->\s*[^:]+)?\s*:\s*[^\s#]/.test(heading)) return index;
  if (style === 'brace' && /\{.*\}\s*[,;)]*\s*(?:\/\/.*)?$/.test(heading)) return index;
  let opened = heading.includes('{');
  for (let i = index + 1; i < lines.length; i++) {
    const line = lines[i]!.trimEnd();
    if (!line || /^\s*(?:\/\/|#(?:\s|$))/.test(line)) continue;
    const prefix = line.match(/^\s*/)?.[0] ?? '';
    if (style === 'indent' && prefix.length <= indent.length) return i - 1;
    if (style === 'brace') {
      if (opened && prefix === indent && /^\}\s*[,;)]*\s*(?:\/\/.*)?$/.test(line.trimStart())) return i;
      if (!opened && prefix === indent && !/^[{)]/.test(line.trimStart())) return undefined;
      opened ||= line.includes('{');
    }
    if (style === 'end' && prefix === indent && /^end\b/.test(line.trimStart())) return i;
    if (style !== 'indent' && prefix.length < indent.length) break;
  }
  return style === 'indent' ? lines.length - 1 : undefined;
}

export function sourceCases(lines: readonly string[], path: string, testFile: boolean): SourceCase[] {
  const family = testLanguageFamily(path);
  if (!family) return [];

  const applicableRules = (rules[family] ?? []).filter(rule => testFile || rule.annotation);
  if (!applicableRules.length) return [];
  const registered = testFile && family === 'csharp' ? new Set(lines.flatMap(line => {
    const name = csRegistration.exec(line)?.[1];
    return name ? [name] : [];
  })) : undefined;

  const found: SourceCase[] = [];
  for (const [i, line] of lines.entries()) {
    for (const rule of applicableRules) {
      const match = rule.heading.exec(line);
      if (!match) continue;
      const name = family === 'cpp' ? match.slice(1).join('.') : match[1] ?? match[2];
      if (!name) continue;
      const annotation = rule.annotation ? precedingAnnotation(lines, i, rule.annotation) : undefined;
      if (rule.annotation && annotation === undefined && !registered?.has(name)) continue;
      const end = bodyEnd(lines, i, rule.end);
      if (end === undefined) continue;
      found.push({ name, start: (annotation ?? i) + 1, end: end + 1 });
      break;
    }
  }
  return found;
}

const assertionCall = /\b(?:assert\w*|expect\w*|check|equal|reject|fail)\s*(?:<[ \t\w.:<>,?\[\]]+>)?\s*!?\s*\(/i;

export function isAssertionLine(text: string, languageFamily: string | undefined): boolean {
  if (/^(?:\/\/|#(?:\s|$)|\/\*|\*)/.test(text)) return false;
  return assertionCall.test(text)
    || (languageFamily === 'python' && /^assert\s+\S/.test(text))
    || (languageFamily === 'go' && /\b\w+\.(?:Errorf?|Fatalf?|FailNow)\s*\(/.test(text))
    || (languageFamily === 'cpp' && /\bREQUIRE\w*\s*\(/.test(text))
    || (languageFamily === 'ruby' && /^assert\w*\s+\S/.test(text))
    || (languageFamily === 'swift' && /\b(?:XCTAssert\w*|XCTFail)\s*\(/.test(text));
}
