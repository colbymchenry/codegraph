import type { Language } from '../../types';

/**
 * The languages read by Haskell's rules: curried application, operators as
 * functions, one symbol per multi-equation definition, and `M.f` naming `f`
 * in the module the file's imports call `M`.
 */
export const HASKELL_FAMILY: ReadonlySet<Language> = new Set<Language>(['haskell', 'daml']);
