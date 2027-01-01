import type { Language } from '../types';

/**
 * Languages read by another language's rules. Rattle is Rust with contracts:
 * it has Rust's items, paths, `use`, modules, traits and method calls, so a
 * rule written for Rust is Rattle's too, a future one included. Code that asks
 * "is this Rust?" to choose a rule asks it of `rulesOf(language)`; code that
 * names the language to a user keeps the language itself.
 */
const RULES_OF: Partial<Record<Language, Language>> = {
  rattle: 'rust',
};

/** The language whose rules read `language`: itself, unless it is a dialect of another. */
export function rulesOf<L extends Language | string>(language: L): L {
  return (RULES_OF[language as Language] as L | undefined) ?? language;
}
