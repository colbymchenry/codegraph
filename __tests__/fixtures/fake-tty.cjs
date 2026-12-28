/**
 * Preloaded with `--require` so a CLI command whose stdin is a pipe takes it for
 * a terminal and asks its questions there: the test answers by writing to it.
 */
Object.defineProperty(process.stdin, 'isTTY', { value: true });
process.stdin.setRawMode = () => process.stdin;
