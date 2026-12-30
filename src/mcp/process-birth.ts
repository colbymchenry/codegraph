import * as fs from 'fs';
import { getKernel } from '../extraction/kernel/loader';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const POSITIVE_DECIMAL = '[1-9][0-9]{0,19}';
const linuxBirth = new RegExp(`^linux:${UUID}:${POSITIVE_DECIMAL}:${POSITIVE_DECIMAL}:${POSITIVE_DECIMAL}$`);
const darwinBirth = new RegExp(`^darwin:${UUID}:${POSITIVE_DECIMAL}$`);
const bootIdPattern = new RegExp(`^${UUID}$`);

/** The host boot and, on Linux, the PID and time namespaces that qualify a birth. */
export function processBirthDomain(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() !== value) return undefined;
  const pattern = process.platform === 'linux' ? linuxBirth : process.platform === 'darwin' ? darwinBirth : undefined;
  if (!pattern?.test(value)) return undefined;
  const separator = value.lastIndexOf(':');
  const ticks = value.slice(separator + 1);
  if (ticks.length === 20 && ticks > '18446744073709551615') return undefined;
  return value.slice(0, separator);
}

let linuxDomain: string | null | undefined;

function readLinuxDomain(): string | undefined {
  const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  if (!bootIdPattern.test(boot)) return undefined;
  // A procfs mounted from a parent namespace uses its PIDs in /proc/<pid>.
  // Only trust a mount whose view of this process has no nested PID mapping.
  const status = fs.readFileSync('/proc/self/status', 'utf8');
  if (/^NSpid:[\t ]+(\d+)[\t ]*$/m.exec(status)?.[1] !== String(process.pid)) return undefined;
  const pidNamespace = /^pid:\[([1-9][0-9]*)\]$/.exec(fs.readlinkSync('/proc/self/ns/pid'))?.[1];
  // procfs offsets starttime by the reader's time namespace.
  const timeNamespace = /^time:\[([1-9][0-9]*)\]$/.exec(fs.readlinkSync('/proc/self/ns/time'))?.[1];
  return pidNamespace && timeNamespace ? `linux:${boot}:${pidNamespace}:${timeNamespace}` : undefined;
}

function readLinuxBirth(pid: number): string | undefined {
  if (linuxDomain === undefined) {
    linuxDomain = null; // Cache an unavailable domain even if procfs throws.
    linuxDomain = readLinuxDomain() ?? null;
  }
  if (!linuxDomain) return undefined;
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  // comm (field 2) is parenthesized but can itself contain whitespace and
  // parentheses. Everything after its final ")" starts with field 3.
  const commEnd = stat.lastIndexOf(')');
  if (commEnd < 0) return undefined;
  const startTime = stat.slice(commEnd + 1).trimStart().split(/\s+/, 20)[19];
  return `${linuxDomain}:${startTime}`;
}

/** A stable OS creation identity, or undefined if verification is unavailable. */
export function readProcessBirth(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
  try {
    let birth: string | null | undefined;
    if (process.platform === 'linux') {
      birth = readLinuxBirth(pid);
    } else if (process.platform === 'darwin' && process.env.CODEGRAPH_KERNEL !== '0') {
      birth = getKernel()?.processBirthIdentity?.(pid);
    }
    return birth && processBirthDomain(birth) ? birth : undefined;
  } catch {
    return undefined;
  }
}
