import { beforeAll } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../../src/extraction/grammars';
import { Project } from '../../src/mpx/project';
import type { MpxProfile } from '../../src/mpx/types';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['javascript', 'typescript', 'tsx']);
});

export function analyze(files: Record<string, string>, profile: MpxProfile = {}) {
  const project = new Project(new Map(Object.entries(files)), profile, '/project', null);
  project.run();
  return project;
}
