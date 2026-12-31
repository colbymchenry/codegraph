import * as fs from 'fs';
import { describe, expect, it, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

describe('Linux process birth identity', () => {
  it.each(['a visible time namespace', 'a missing time namespace', 'a parent PID namespace'] as const)(
    'handles %s while reading procfs',
    async (scenario) => {
      vi.resetModules();
      const { readProcessBirth } = await import('../src/mcp/process-birth');
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const bootId = '12345678-abcd-1234-9abc-123456789abc';
      const pid = 42;
      const startTicks = '12345';
      const stat = ['S', ...Array<string>(18).fill('0'), startTicks].join(' ');
      const nspid = scenario === 'a parent PID namespace' ? `999\t${process.pid}` : String(process.pid);
      const files = new Map([
        ['/proc/sys/kernel/random/boot_id', `${bootId}\n`],
        ['/proc/self/status', `Name:\tcodegraph\nNSpid:\t${nspid}\n`],
        [`/proc/${pid}/stat`, `${pid} (child (with spaces)) ${stat}\n`],
      ]);
      const readFile = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: string) => {
        const value = files.get(file);
        if (value === undefined) throw new Error(`Unexpected procfs read: ${file}`);
        return value;
      }) as typeof fs.readFileSync);
      const readlink = vi.spyOn(fs, 'readlinkSync').mockImplementation(((file: string) => {
        if (file === '/proc/self/ns/pid') return 'pid:[4026531836]';
        if (file === '/proc/self/ns/time' && scenario === 'a visible time namespace') return 'time:[4026531834]';
        throw Object.assign(new Error('Namespace unavailable'), { code: 'ENOENT' });
      }) as typeof fs.readlinkSync);

      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      try {
        const expected = scenario === 'a visible time namespace'
          ? `linux:${bootId}:4026531836:4026531834:${startTicks}` : undefined;
        expect(readProcessBirth(pid)).toBe(expected);
        expect(readProcessBirth(pid)).toBe(expected);
        expect(readlink).toHaveBeenCalledTimes(scenario === 'a parent PID namespace' ? 0 : 2);
        expect(readFile).toHaveBeenCalledTimes(expected ? 4 : 2);
      } finally {
        Object.defineProperty(process, 'platform', platform);
        readlink.mockRestore();
        readFile.mockRestore();
      }
    },
  );
});
