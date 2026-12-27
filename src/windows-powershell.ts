/**
 * Starting Windows PowerShell 5.1 (`powershell.exe`) from CodeGraph.
 *
 * PowerShell 7 puts its own module folders at the front of the process's
 * `PSModulePath`, and every child process inherits the variable. A CodeGraph
 * started from a PowerShell 7 window, or by an agent that was, therefore hands
 * those folders to the Windows PowerShell it runs, which then loads PowerShell
 * 7's copy of a module in place of its own. Those copies are built for a .NET
 * Windows PowerShell does not have: `Expand-Archive` fails with `Cannot find an
 * overload for "ExtractToDirectory" and the argument count: "3"`, and
 * `codegraph upgrade` rolled back every time (#3436, #3502).
 */

/**
 * The environment for a `powershell.exe` child: `base` without `PSModulePath`.
 * Started without the variable, Windows PowerShell builds its own module path
 * from the registry and its defaults, as it does in a fresh console. Windows
 * reads the name in any letter case, and a copied environment is a plain
 * object, so every spelling is dropped. `base` is not changed.
 */
export function windowsPowerShellEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.toLowerCase() !== 'psmodulepath') env[key] = value;
  }
  return env;
}

/**
 * PowerShell statements that load the Archive module of the PowerShell that is
 * running them, so the `Expand-Archive` after them is that one's own. It holds
 * where {@link windowsPowerShellEnv} cannot reach: a machine whose saved
 * `PSModulePath` lists PowerShell 7's folders, and `install.ps1`, which a
 * person or an agent starts themselves. A PowerShell without the module at
 * that path keeps looking it up as before.
 */
export const IMPORT_OWN_ARCHIVE_MODULE = [
  `$archive=Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Archive\\Microsoft.PowerShell.Archive.psd1'`,
  `if (Test-Path -LiteralPath $archive) { Import-Module $archive -Force }`,
];
