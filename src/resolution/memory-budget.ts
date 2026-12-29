/**
 * Memory headroom for worker-pool sizing — cgroup-honest on Linux,
 * reclaim-honest on macOS.
 *
 * `os.freemem()` reads /proc/meminfo, which inside a container reports the
 * HOST's (or VM's) memory, not the cgroup's — the same blindness os.cpus()
 * has for cpusets. A resolver pool sized by cores alone OOM-killed a
 * kernel-scale index in a 7GB-capped container (migration plan §7a.1:
 * oom_kill=5, six ~1GB workers at true 8-core concurrency), so pool sizing
 * combines a CPU term with the memory headroom this module reports.
 *
 * On macOS `os.freemem()` has the OPPOSITE failure: it counts only
 * `free_count` pages, and macOS deliberately keeps RAM full of reclaimable
 * cache — a mostly-idle 64GB machine reads ~1GB "free", so the memory term
 * capped the resolver pool at 2 workers where the CPU term allowed 6
 * (measured on the dubbo warm-wall bench: resolution settle 3.0s at 2
 * workers vs 1.9s at 6, ~1.5–2s of init wall). `darwinMemoryAvailable`
 * reports what Activity Monitor calls available — free + inactive +
 * speculative + purgeable pages — the same reclaimable-inclusive convention
 * the Linux branch uses by crediting `inactive_file` back.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Parse a cgroup value file: numeric bytes, or null for absent/'max'. */
function readCgroupBytes(filePath: string): number | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (raw === 'max') return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/** `inactive_file` from a cgroup memory.stat file — reclaimable page cache. */
function readInactiveFile(statPath: string): number {
  try {
    const content = fs.readFileSync(statPath, 'utf8');
    const exact = /^inactive_file (\d+)$/m.exec(content);
    if (exact) return Number.parseInt(exact[1]!, 10);
    const total = /^total_inactive_file (\d+)$/m.exec(content);
    return total ? Number.parseInt(total[1]!, 10) : 0;
  } catch {
    return 0;
  }
}

export interface CgroupMemoryOptions {
  procCgroupPath?: string;
  cgroupRoot?: string;
  platform?: NodeJS.Platform;
}

/**
 * Walk from `baseDir/<relPath>` up to `baseDir` (inclusive), sanitizing
 * segments so `/proc/self/cgroup` entries can never escape `baseDir`.
 */
function cgroupAncestorDirs(baseDir: string, relPath: string | null): string[] {
  const dirs: string[] = [];
  const segments = (relPath ?? '')
    .split('/')
    .filter((s) => s.length > 0 && s !== '.' && s !== '..');
  for (let i = segments.length; i >= 0; i--) {
    dirs.push(i === 0 ? baseDir : path.join(baseDir, ...segments.slice(0, i)));
  }
  return dirs;
}

/** Extract v2 unified path (`0::<path>`) and v1 memory controller path from `/proc/self/cgroup`. */
function parseProcCgroup(procCgroupPath: string): { v2Path: string | null; v1MemoryPath: string | null } {
  let v2Path: string | null = null;
  let v1MemoryPath: string | null = null;
  try {
    const content = fs.readFileSync(procCgroupPath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      if (!rawLine) continue;
      const firstColon = rawLine.indexOf(':');
      if (firstColon < 0) continue;
      const secondColon = rawLine.indexOf(':', firstColon + 1);
      if (secondColon < 0) continue;
      const id = rawLine.slice(0, firstColon);
      const controllers = rawLine.slice(firstColon + 1, secondColon);
      const relPath = rawLine.slice(secondColon + 1).trim();
      if (id === '0' && controllers === '') {
        v2Path = relPath;
      } else if (controllers.split(',').includes('memory')) {
        v1MemoryPath = relPath;
      }
    }
  } catch {
    // Unreadable /proc/self/cgroup — callers still inspect root cgroup files.
  }
  return { v2Path, v1MemoryPath };
}

/**
 * Available headroom under the cgroup memory limit (v2 then v1), or null
 * when uncontained (no limit, non-Linux, or unreadable). Never throws.
 *
 * Reclaimable page cache (`inactive_file`) is credited back: `memory.current`
 * counts it as usage, but the kernel reclaims it on demand — after a bulk
 * parse the cache is stuffed with the DB's own pages, and the naive
 * `max − current` read 57MB of headroom on a 6GB container and silently
 * disabled the resolver pool (§7a.1 diagnostic run). This is the same
 * working-set convention `docker stats` uses.
 */
export function cgroupMemoryAvailable(opts: CgroupMemoryOptions = {}): number | null {
  const platform = opts.platform ?? process.platform;
  if (platform !== 'linux') return null;

  const cgroupRoot = opts.cgroupRoot ?? '/sys/fs/cgroup';
  const procCgroupPath = opts.procCgroupPath ?? '/proc/self/cgroup';
  const { v2Path, v1MemoryPath } = parseProcCgroup(procCgroupPath);

  // v2 unified hierarchy: check the process's own cgroup and every ancestor up
  // to the mount root, keeping the tightest headroom across memory.max and
  // memory.high (systemd services frequently cap nested units with MemoryHigh
  // while root /sys/fs/cgroup/memory.max stays 'max').
  let minV2Headroom: number | null = null;
  for (const dir of cgroupAncestorDirs(cgroupRoot, v2Path)) {
    const v2Max = readCgroupBytes(path.join(dir, 'memory.max'));
    const v2High = readCgroupBytes(path.join(dir, 'memory.high'));
    const limit =
      v2Max !== null && v2High !== null ? Math.min(v2Max, v2High) : (v2Max ?? v2High);
    if (limit === null) continue;
    const current = readCgroupBytes(path.join(dir, 'memory.current')) ?? 0;
    const reclaimable = readInactiveFile(path.join(dir, 'memory.stat'));
    const headroom = Math.max(0, limit - Math.max(0, current - reclaimable));
    minV2Headroom = minV2Headroom === null ? headroom : Math.min(minV2Headroom, headroom);
  }
  if (minV2Headroom !== null) return minV2Headroom;

  // v1 memory controller hierarchy
  let minV1Headroom: number | null = null;
  const v1Base = path.join(cgroupRoot, 'memory');
  for (const dir of cgroupAncestorDirs(v1Base, v1MemoryPath)) {
    const v1Limit = readCgroupBytes(path.join(dir, 'memory.limit_in_bytes'));
    // v1 reports "no limit" as a huge sentinel (~PAGE_COUNTER_MAX); treat
    // anything at or beyond half the address-space-ish range as uncontained.
    if (v1Limit === null || v1Limit >= 2 ** 60) continue;
    const usage = readCgroupBytes(path.join(dir, 'memory.usage_in_bytes')) ?? 0;
    const reclaimable = readInactiveFile(path.join(dir, 'memory.stat'));
    const headroom = Math.max(0, v1Limit - Math.max(0, usage - reclaimable));
    minV1Headroom = minV1Headroom === null ? headroom : Math.min(minV1Headroom, headroom);
  }
  return minV1Headroom;
}

/**
 * Reclaimable-inclusive available memory on macOS, or null elsewhere / on
 * any parse failure (→ callers fall back to `os.freemem()`). Reads
 * `/usr/bin/vm_stat` — the stable public interface over host_statistics64 —
 * once per call (pool sizing runs it once per init; a few ms). Never throws.
 */
export function darwinMemoryAvailable(): number | null {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: 2000 });
    const pageMatch = /page size of (\d+) bytes/.exec(out);
    const pageSize = pageMatch ? Number.parseInt(pageMatch[1]!, 10) : 16384;
    const count = (label: string): number => {
      const m = new RegExp(`^${label}:\\s+(\\d+)`, 'm').exec(out);
      return m ? Number.parseInt(m[1]!, 10) : 0;
    };
    const pages =
      count('Pages free') +
      count('Pages inactive') +
      count('Pages speculative') +
      count('Pages purgeable');
    const bytes = pages * pageSize;
    return bytes > 0 && Number.isFinite(bytes) ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * The budget pool sizing divides: the smaller of system free memory and the
 * cgroup headroom (when contained), with the macOS reclaimable-inclusive
 * reading replacing the too-small darwin `freemem`. Conservative by
 * construction — every number shrinks as the process itself grows.
 */
export function memoryBudgetBytes(): number {
  const free = os.freemem();
  const cgroup = cgroupMemoryAvailable();
  if (cgroup !== null) return Math.min(free, cgroup);
  // darwinAvailable ⊇ free by construction (the sum includes free pages);
  // max() guards a hypothetical undercounting parse.
  const darwin = darwinMemoryAvailable();
  return darwin === null ? free : Math.max(free, darwin);
}
