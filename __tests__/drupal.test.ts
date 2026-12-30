/**
 * Tests for Drupal framework resolver.
 *
 * Unit tests cover drupalResolver.detect(), extract() (routes + hooks), and resolve().
 * Integration tests use a real CodeGraph instance with a temporary Drupal project layout.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';
import { generateNodeId } from '../src/extraction/tree-sitter-helpers';
import { drupalResolver } from '../src/resolution/frameworks/drupal';
import type { ResolutionContext } from '../src/resolution/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContext(
  overrides: Partial<ResolutionContext> = {},
): ResolutionContext {
  return {
    getNodesInFile: () => [],
    getNodesByName: () => [],
    getNodesByQualifiedName: () => [],
    getNodesByKind: () => [],
    fileExists: () => false,
    readFile: () => null,
    getProjectRoot: () => '/project',
    getAllFiles: () => [],
    getNodesByLowerName: () => [],
    getImportMappings: () => [],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// detect()
// ---------------------------------------------------------------------------

describe('drupalResolver.detect', () => {
  it('returns true when composer.json has a drupal/ dependency', () => {
    const ctx = makeContext({
      readFile: (f) =>
        f === 'composer.json'
          ? JSON.stringify({
              require: {
                'drupal/core-recommended': '~10.5',
                'drush/drush': '^13',
              },
            })
          : null,
    });
    expect(drupalResolver.detect(ctx)).toBe(true);
  });

  it('returns true when drupal/ dependency is in require-dev', () => {
    const ctx = makeContext({
      readFile: (f) =>
        f === 'composer.json'
          ? JSON.stringify({ 'require-dev': { 'drupal/core': '^10' } })
          : null,
    });
    expect(drupalResolver.detect(ctx)).toBe(true);
  });

  it('returns false when composer.json has no drupal/ dependencies', () => {
    const ctx = makeContext({
      readFile: (f) =>
        f === 'composer.json'
          ? JSON.stringify({
              require: { 'laravel/framework': '^10', php: '>=8.1' },
            })
          : null,
    });
    expect(drupalResolver.detect(ctx)).toBe(false);
  });

  it('returns false when composer.json is absent', () => {
    const ctx = makeContext({ readFile: () => null });
    expect(drupalResolver.detect(ctx)).toBe(false);
  });

  it('returns false when composer.json is malformed JSON', () => {
    const ctx = makeContext({ readFile: () => '{ bad json' });
    expect(drupalResolver.detect(ctx)).toBe(false);
  });

  it('returns true for a contrib module with empty require (composer name/type)', () => {
    const ctx = makeContext({
      readFile: (f) =>
        f === 'composer.json'
          ? JSON.stringify({
              name: 'drupal/admin_toolbar',
              type: 'drupal-module',
              require: {},
            })
          : null,
    });
    expect(drupalResolver.detect(ctx)).toBe(true);
  });

  it('returns true via the *.info.yml fallback when composer.json is absent', () => {
    const ctx = makeContext({
      readFile: () => null,
      getAllFiles: () => [
        'mymodule/mymodule.info.yml',
        'mymodule/mymodule.routing.yml',
      ],
    });
    expect(drupalResolver.detect(ctx)).toBe(true);
  });

  it('returns false for a stray *.info.yml with no Drupal PHP/route file', () => {
    const ctx = makeContext({
      readFile: () => null,
      getAllFiles: () => ['some/unrelated.info.yml'],
    });
    expect(drupalResolver.detect(ctx)).toBe(false);
  });
});

describe('drupalResolver.claimsReference', () => {
  it('claims FQCN handler refs and hook names the pre-filter would drop', () => {
    expect(drupalResolver.claimsReference!('\\Drupal\\m\\Form\\SettingsForm')).toBe(true);
    expect(drupalResolver.claimsReference!('\\Drupal\\m\\Controller\\C:setNoJsCookie')).toBe(true);
    expect(drupalResolver.claimsReference!('hook_form_alter')).toBe(true);
  });

  it('does not claim ordinary identifiers or entity-handler dotted refs', () => {
    expect(drupalResolver.claimsReference!('someHelperFunction')).toBe(false);
    expect(drupalResolver.claimsReference!('comment.default')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// extract() — routing.yml
// ---------------------------------------------------------------------------

describe('drupalResolver.extract — routing.yml', () => {
  const routing = `
mymodule.example:
  path: '/mymodule/example'
  defaults:
    _controller: '\\Drupal\\mymodule\\Controller\\MyController::build'
    _title: 'Example page'
  requirements:
    _permission: 'access content'
`;

  it('emits a route node for each YAML route', () => {
    const { nodes } = drupalResolver.extract!(
      'mymodule/mymodule.routing.yml',
      routing,
    );
    expect(nodes).toHaveLength(1);
    expect(nodes[0]!.kind).toBe('route');
    expect(nodes[0]!.name).toBe('/mymodule/example');
  });

  it('sets qualifiedName to filePath::routeName', () => {
    const { nodes } = drupalResolver.extract!(
      'mymodule/mymodule.routing.yml',
      routing,
    );
    expect(nodes[0]!.qualifiedName).toBe(
      'mymodule/mymodule.routing.yml::mymodule.example',
    );
  });

  it('emits a references edge to the controller FQCN', () => {
    const { references } = drupalResolver.extract!(
      'mymodule/mymodule.routing.yml',
      routing,
    );
    expect(references).toHaveLength(1);
    expect(references[0]!.referenceName).toBe(
      '\\Drupal\\mymodule\\Controller\\MyController::build',
    );
    expect(references[0]!.referenceKind).toBe('references');
  });

  it('emits a references edge to a _form handler', () => {
    const src = `
mymodule.settings_form:
  path: '/admin/config/mymodule'
  defaults:
    _form: '\\Drupal\\mymodule\\Form\\SettingsForm'
    _title: 'MyModule settings'
  requirements:
    _permission: 'administer site configuration'
`;
    const { nodes, references } = drupalResolver.extract!(
      'mymodule/mymodule.routing.yml',
      src,
    );
    expect(nodes).toHaveLength(1);
    expect(references[0]!.referenceName).toBe(
      '\\Drupal\\mymodule\\Form\\SettingsForm',
    );
  });

  it('handles multiple routes in one file', () => {
    const src = `
mod.page_one:
  path: '/page-one'
  defaults:
    _controller: '\\Drupal\\mod\\Controller\\PageController::one'
  requirements:
    _permission: 'access content'

mod.page_two:
  path: '/page-two'
  defaults:
    _controller: '\\Drupal\\mod\\Controller\\PageController::two'
  requirements:
    _permission: 'access content'
`;
    const { nodes, references } = drupalResolver.extract!(
      'mod/mod.routing.yml',
      src,
    );
    expect(nodes).toHaveLength(2);
    expect(nodes.map((n) => n.name)).toContain('/page-one');
    expect(nodes.map((n) => n.name)).toContain('/page-two');
    expect(references).toHaveLength(2);
  });

  it('skips commented-out lines', () => {
    const src = `
mod.page:
  path: '/page'
  defaults:
    #_controller: '\\Drupal\\mod\\Controller\\Old::build'
    _controller: '\\Drupal\\mod\\Controller\\New::build'
  requirements:
    _permission: 'access content'
`;
    const { references } = drupalResolver.extract!('mod/mod.routing.yml', src);
    expect(references).toHaveLength(1);
    expect(references[0]!.referenceName).toContain('New');
  });

  it('includes HTTP methods in the route node name when present', () => {
    const src = `
mod.api:
  path: '/api/resource'
  defaults:
    _controller: '\\Drupal\\mod\\Controller\\ApiController::get'
  methods: [GET, POST]
  requirements:
    _permission: 'access content'
`;
    const { nodes } = drupalResolver.extract!('mod/mod.routing.yml', src);
    expect(nodes[0]!.name).toContain('GET');
    expect(nodes[0]!.name).toContain('POST');
  });

  it('returns empty result for non-routing-yml files', () => {
    const { nodes, references } = drupalResolver.extract!(
      'mymodule.module',
      '<?php\n',
    );
    // Module files go through hook detection, not route extraction
    expect(nodes).toHaveLength(0);
  });

  it('returns empty result for files with no valid routes', () => {
    const { nodes, references } = drupalResolver.extract!(
      'some.routing.yml',
      '# empty\n',
    );
    expect(nodes).toHaveLength(0);
    expect(references).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// extract() — hook detection in .module files
// ---------------------------------------------------------------------------

describe('drupalResolver.extract — hook detection', () => {
  it('detects hook implementation via docblock (Strategy A)', () => {
    const src = `<?php

/**
 * Implements hook_form_alter().
 */
function mymodule_form_alter(&$form, $form_state, $form_id) {
  // ...
}
`;
    const { references } = drupalResolver.extract!(
      'web/modules/custom/mymodule/mymodule.module',
      src,
    );
    const hookRef = references.find(
      (r) => r.referenceName === 'hook_form_alter',
    );
    expect(hookRef).toBeDefined();
    expect(hookRef!.referenceKind).toBe('references');
  });

  it('detects hook implementation via name pattern (Strategy B)', () => {
    const src = `<?php

function mymodule_views_data() {
  return [];
}
`;
    const { references } = drupalResolver.extract!(
      'web/modules/custom/mymodule/mymodule.module',
      src,
    );
    const hookRef = references.find(
      (r) => r.referenceName === 'hook_views_data',
    );
    expect(hookRef).toBeDefined();
  });

  it('does not emit a hook ref for non-hook helper functions', () => {
    // 'other_module_helper' doesn't start with 'mymodule_', so no hook ref
    const src = `<?php
function other_module_helper() {}
`;
    const { references } = drupalResolver.extract!(
      'web/modules/custom/mymodule/mymodule.module',
      src,
    );
    expect(references).toHaveLength(0);
  });

  it('detects hooks in .install files', () => {
    const src = `<?php
/**
 * Implements hook_schema().
 */
function mymodule_schema() {
  return [];
}
`;
    const { references } = drupalResolver.extract!(
      'web/modules/custom/mymodule/mymodule.install',
      src,
    );
    const hookRef = references.find((r) => r.referenceName === 'hook_schema');
    expect(hookRef).toBeDefined();
  });

  it('detects hooks in .theme files', () => {
    const src = `<?php
/**
 * Implements hook_preprocess_node().
 */
function mytheme_preprocess_node(&$variables) {}
`;
    const { references } = drupalResolver.extract!(
      'web/themes/custom/mytheme/mytheme.theme',
      src,
    );
    const hookRef = references.find(
      (r) => r.referenceName === 'hook_preprocess_node',
    );
    expect(hookRef).toBeDefined();
  });

  it('does not duplicate refs when both docblock and name pattern match', () => {
    // Strategy A matches first and adds to docblockMatched set;
    // Strategy B skips already-matched functions.
    const src = `<?php
/**
 * Implements hook_form_alter().
 */
function mymodule_form_alter(&$form, $form_state, $form_id) {}
`;
    const { references } = drupalResolver.extract!(
      'web/modules/custom/mymodule/mymodule.module',
      src,
    );
    const hookRefs = references.filter(
      (r) => r.referenceName === 'hook_form_alter',
    );
    expect(hookRefs).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// resolve()
// ---------------------------------------------------------------------------

describe('drupalResolver.resolve', () => {
  it('resolves a _controller FQCN with ::method to the method node', () => {
    const methodNode = {
      id: 'method:abc123',
      kind: 'method' as const,
      name: 'build',
      qualifiedName: 'MyController::build',
      filePath: 'web/modules/custom/mymodule/src/Controller/MyController.php',
      language: 'php' as const,
      startLine: 10,
      endLine: 20,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const classNode = {
      id: 'class:def456',
      kind: 'class' as const,
      name: 'MyController',
      qualifiedName: 'MyController',
      filePath: 'web/modules/custom/mymodule/src/Controller/MyController.php',
      language: 'php' as const,
      startLine: 5,
      endLine: 30,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const ctx = makeContext({
      getNodesByName: (name) => (name === 'MyController' ? [classNode] : []),
      getNodesInFile: () => [classNode, methodNode],
    });
    const ref = {
      fromNodeId: 'route:x',
      referenceName: '\\Drupal\\mymodule\\Controller\\MyController::build',
      referenceKind: 'references' as const,
      line: 1,
      column: 0,
      filePath: 'mymodule.routing.yml',
      language: 'yaml' as const,
    };
    const resolved = drupalResolver.resolve(ref, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved!.targetNodeId).toBe('method:abc123');
    expect(resolved!.confidence).toBeGreaterThanOrEqual(0.85);
  });

  it('resolves a _form FQCN (no ::method) to the class node', () => {
    const classNode = {
      id: 'class:form123',
      kind: 'class' as const,
      name: 'SettingsForm',
      qualifiedName: 'SettingsForm',
      filePath: 'web/modules/custom/mymodule/src/Form/SettingsForm.php',
      language: 'php' as const,
      startLine: 1,
      endLine: 50,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const ctx = makeContext({
      getNodesByName: (name) => (name === 'SettingsForm' ? [classNode] : []),
    });
    const ref = {
      fromNodeId: 'route:x',
      referenceName: '\\Drupal\\mymodule\\Form\\SettingsForm',
      referenceKind: 'references' as const,
      line: 1,
      column: 0,
      filePath: 'mymodule.routing.yml',
      language: 'yaml' as const,
    };
    const resolved = drupalResolver.resolve(ref, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved!.targetNodeId).toBe('class:form123');
  });

  it('returns null when the target class cannot be found', () => {
    const ctx = makeContext({ getNodesByName: () => [] });
    const ref = {
      fromNodeId: 'route:x',
      referenceName: '\\Drupal\\mymodule\\Controller\\Missing::method',
      referenceKind: 'references' as const,
      line: 1,
      column: 0,
      filePath: 'mymodule.routing.yml',
      language: 'yaml' as const,
    };
    expect(drupalResolver.resolve(ref, ctx)).toBeNull();
  });

  it('resolves a single-colon controller-service ref (Class:method)', () => {
    const methodNode = {
      id: 'method:nojs1',
      kind: 'method' as const,
      name: 'setNoJsCookie',
      qualifiedName: 'BigPipeController::setNoJsCookie',
      filePath: 'core/modules/big_pipe/src/Controller/BigPipeController.php',
      language: 'php' as const,
      startLine: 10,
      endLine: 20,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const classNode = {
      id: 'class:nojs2',
      kind: 'class' as const,
      name: 'BigPipeController',
      qualifiedName: 'BigPipeController',
      filePath: 'core/modules/big_pipe/src/Controller/BigPipeController.php',
      language: 'php' as const,
      startLine: 5,
      endLine: 30,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const ctx = makeContext({
      getNodesByName: (name) => (name === 'BigPipeController' ? [classNode] : []),
      getNodesInFile: () => [classNode, methodNode],
    });
    const ref = {
      fromNodeId: 'route:x',
      referenceName: '\\Drupal\\big_pipe\\Controller\\BigPipeController:setNoJsCookie',
      referenceKind: 'references' as const,
      line: 1,
      column: 0,
      filePath: 'big_pipe.routing.yml',
      language: 'yaml' as const,
    };
    const resolved = drupalResolver.resolve(ref, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved!.targetNodeId).toBe('method:nojs1');
  });
});

// ---------------------------------------------------------------------------
// extract() — event subscribers (getSubscribedEvents)
// ---------------------------------------------------------------------------

describe('drupalResolver.extract — event subscribers', () => {
  const filePath =
    'web/modules/custom/mymodule/src/EventSubscriber/RequestSubscriber.php';

  // The fixture from #3492, with the interface the issue's class declares.
  const subscriber = `<?php
namespace Drupal\\mymodule\\EventSubscriber;

use Symfony\\Component\\EventDispatcher\\EventSubscriberInterface;
use Symfony\\Component\\HttpKernel\\KernelEvents;

final class RequestSubscriber implements EventSubscriberInterface {
  public static function getSubscribedEvents(): array {
    return [KernelEvents::REQUEST => ['onRequest', 100]];
  }
  public function onRequest($event): void {}
}
`;

  it("links the issue fixture: ['onRequest', 100] names onRequest, not 100", () => {
    const { references } = drupalResolver.extract!(filePath, subscriber);
    expect(references.map((r) => r.referenceName)).toEqual([
      `drupal:event-subscriber:${filePath}#onRequest`,
    ]);
    const ref = references[0]!;
    expect(ref.referenceKind).toBe('references');
    expect(ref.line).toBe(8);
    expect(ref.fromNodeId).toBe(
      generateNodeId(filePath, 'method', 'getSubscribedEvents', 8),
    );
  });

  it('handles the plain string form', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "return ['kernel.request' => 'onRequest'];",
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references.map((r) => r.referenceName)).toEqual([
      `drupal:event-subscriber:${filePath}#onRequest`,
    ]);
  });

  it('handles several listeners for one event, and several events', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "return [KernelEvents::REQUEST => [['onRequest', 100], ['onLateRequest', -100]], KernelEvents::RESPONSE => 'onResponse'];",
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references.map((r) => r.referenceName).sort()).toEqual(
      ['onRequest', 'onLateRequest', 'onResponse']
        .map((m) => `drupal:event-subscriber:${filePath}#${m}`)
        .sort(),
    );
  });

  it('handles a method registered with no priority', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "return [KernelEvents::REQUEST => ['onRequest']];",
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references).toHaveLength(1);
    expect(references[0]!.referenceName).toBe(
      `drupal:event-subscriber:${filePath}#onRequest`,
    );
  });

  it('handles the array() spelling', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "return array(KernelEvents::REQUEST => array('onRequest', 100));",
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references).toHaveLength(1);
    expect(references[0]!.referenceName).toBe(
      `drupal:event-subscriber:${filePath}#onRequest`,
    );
  });

  it('emits one ref when a method is registered for two events', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "return [KernelEvents::REQUEST => 'onRequest', KernelEvents::RESPONSE => 'onRequest'];",
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references).toHaveLength(1);
  });

  it('ignores a value that is not a valid method name', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "return [KernelEvents::REQUEST => ['not a method', 100]];",
    );
    expect(drupalResolver.extract!(filePath, src).references).toHaveLength(0);
  });

  it('ignores a non-string listener value', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      'return [KernelEvents::REQUEST => SomeClass::CONSTANT];',
    );
    expect(drupalResolver.extract!(filePath, src).references).toHaveLength(0);
  });

  it('ignores a getSubscribedEvents that returns a variable it never assigns', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      'return $events;',
    );
    expect(drupalResolver.extract!(filePath, src).references).toHaveLength(0);
  });

  it('reads a registration built up in a returned variable', () => {
    // The way Drupal core often writes it (ExceptionLoggingSubscriber,
    // RedirectResponseSubscriber): keyed appends, then `return $events;`.
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "$events[KernelEvents::REQUEST][] = ['onRequest', 255];\n    return $events;",
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references.map((r) => r.referenceName)).toEqual([
      `drupal:event-subscriber:${filePath}#onRequest`,
    ]);
    expect(references[0]!.fromNodeId).toBe(
      generateNodeId(filePath, 'method', 'getSubscribedEvents', 8),
    );
  });

  it('reads a returned variable seeded with an array, then added to', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "$events = ['kernel.request' => 'onRequest'];\n" +
        "    $events[KernelEvents::RESPONSE][] = ['onResponse', 10];\n" +
        '    return $events;',
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references.map((r) => r.referenceName).sort()).toEqual(
      ['onRequest', 'onResponse']
        .map((m) => `drupal:event-subscriber:${filePath}#${m}`)
        .sort(),
    );
  });

  it('does not read a closure return as the method return', () => {
    const src = subscriber.replace(
      "return [KernelEvents::REQUEST => ['onRequest', 100]];",
      "$sort = static function (array $a) { return ['x' => 'sortHelper']; };\n" +
        "    return ['kernel.request' => 'onRequest'];",
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references.map((r) => r.referenceName)).toEqual([
      `drupal:event-subscriber:${filePath}#onRequest`,
    ]);
  });

  it('starts the ref at the modifier line when modifiers sit on their own line', () => {
    const src = subscriber.replace(
      '  public static function getSubscribedEvents(): array {',
      '  public static\n    function getSubscribedEvents(): array {',
    );
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references).toHaveLength(1);
    // `public static` is line 8; the method node starts there, so the ref
    // must too, or the edge hangs off a node that does not exist.
    expect(references[0]!.line).toBe(8);
    expect(references[0]!.fromNodeId).toBe(
      generateNodeId(filePath, 'method', 'getSubscribedEvents', 8),
    );
  });

  it('emits no refs when there is no getSubscribedEvents', () => {
    const src = `<?php
namespace Drupal\\mymodule\\EventSubscriber;

final class PlainSubscriber {
  public function onRequest($event): void {}
}
`;
    expect(drupalResolver.extract!(filePath, src).references).toHaveLength(0);
  });

  it('uses the attribute line for an attributed getSubscribedEvents', () => {
    const src = `<?php
namespace Drupal\\mymodule\\EventSubscriber;

use Symfony\\Component\\EventDispatcher\\EventSubscriberInterface;
use Symfony\\Component\\HttpKernel\\KernelEvents;

final class RequestSubscriber implements EventSubscriberInterface {
  #[\\Override]
  public static function getSubscribedEvents(): array {
    return [KernelEvents::REQUEST => ['onRequest', 100]];
  }
  public function onRequest($event): void {}
}
`;
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references).toHaveLength(1);
    // The method node starts at its attribute, so the ref must too.
    expect(references[0]!.fromNodeId).toBe(
      generateNodeId(filePath, 'method', 'getSubscribedEvents', 8),
    );
  });

  it('ignores a bare getSubscribedEvents declaration without a body', () => {
    const src = `<?php
namespace Symfony\\Component\\EventDispatcher;

interface EventSubscriberInterface {
  public static function getSubscribedEvents();
}
`;
    expect(drupalResolver.extract!(filePath, src).references).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// resolve() — event subscribers
// ---------------------------------------------------------------------------

describe('drupalResolver.resolve — event subscribers', () => {
  const filePath =
    'web/modules/custom/mymodule/src/EventSubscriber/RequestSubscriber.php';

  it('resolves an event-subscriber ref to the method in the same file', () => {
    const methodNode = {
      id: 'method:onrequest1',
      kind: 'method' as const,
      name: 'onRequest',
      qualifiedName: 'RequestSubscriber::onRequest',
      filePath,
      language: 'php' as const,
      startLine: 11,
      endLine: 11,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const classNode = {
      id: 'class:reqsub1',
      kind: 'class' as const,
      name: 'RequestSubscriber',
      qualifiedName: 'RequestSubscriber',
      filePath,
      language: 'php' as const,
      startLine: 7,
      endLine: 12,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const ctx = makeContext({
      getNodesInFile: (f) => (f === filePath ? [classNode, methodNode] : []),
    });
    const ref = {
      fromNodeId: generateNodeId(filePath, 'method', 'getSubscribedEvents', 8),
      referenceName: `drupal:event-subscriber:${filePath}#onRequest`,
      referenceKind: 'references' as const,
      line: 8,
      column: 0,
      filePath,
      language: 'php' as const,
    };
    const resolved = drupalResolver.resolve(ref, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved!.targetNodeId).toBe('method:onrequest1');
    expect(resolved!.confidence).toBeGreaterThanOrEqual(0.9);
    expect(resolved!.resolvedBy).toBe('framework');
  });

  it('returns null when the named method is not in the file', () => {
    const ctx = makeContext({ getNodesInFile: () => [] });
    const ref = {
      fromNodeId: 'method:getsubscribed1',
      referenceName: `drupal:event-subscriber:${filePath}#onRequest`,
      referenceKind: 'references' as const,
      line: 8,
      column: 0,
      filePath,
      language: 'php' as const,
    };
    expect(drupalResolver.resolve(ref, ctx)).toBeNull();
  });

  it('does not resolve to a same-named method from another file', () => {
    const otherMethod = {
      id: 'method:other1',
      kind: 'method' as const,
      name: 'onRequest',
      qualifiedName: 'OtherSubscriber::onRequest',
      filePath: 'web/modules/custom/other/src/EventSubscriber/Other.php',
      language: 'php' as const,
      startLine: 5,
      endLine: 5,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    // The context only ever hands out the ref file's nodes: the other file's
    // method is not among them, so there is nothing to resolve to.
    const ctx = makeContext({
      getNodesInFile: (f) => (f === filePath ? [] : [otherMethod]),
    });
    const ref = {
      fromNodeId: 'method:getsubscribed1',
      referenceName: `drupal:event-subscriber:${filePath}#onRequest`,
      referenceKind: 'references' as const,
      line: 8,
      column: 0,
      filePath,
      language: 'php' as const,
    };
    expect(drupalResolver.resolve(ref, ctx)).toBeNull();
  });

  it('resolves to the registering class method when two classes share the file', () => {
    // Other is defined first and carries an onFoo of its own; the link must
    // land on Multi::onFoo, the class whose getSubscribedEvents named it.
    const method = (cls: string, name: string, line: number) => ({
      id: generateNodeId(filePath, 'method', name, line),
      kind: 'method' as const,
      name,
      qualifiedName: `${cls}::${name}`,
      filePath,
      language: 'php' as const,
      startLine: line,
      endLine: line,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    });
    const otherOnFoo = method('Other', 'onFoo', 6);
    const multiOnFoo = method('Multi', 'onFoo', 12);
    const nodes = [otherOnFoo, method('Multi', 'getSubscribedEvents', 9), multiOnFoo];
    const ctx = makeContext({
      getNodesInFile: (f) => (f === filePath ? nodes : []),
    });
    const ref = {
      fromNodeId: generateNodeId(filePath, 'method', 'getSubscribedEvents', 9),
      referenceName: `drupal:event-subscriber:${filePath}#onFoo`,
      referenceKind: 'references' as const,
      line: 9,
      column: 0,
      filePath,
      language: 'php' as const,
    };
    const resolved = drupalResolver.resolve(ref, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved!.targetNodeId).toBe(multiOnFoo.id);
  });

  it('does not guess between same-named methods when the registering class is unknown', () => {
    const method = (cls: string, line: number) => ({
      id: generateNodeId(filePath, 'method', 'onFoo', line),
      kind: 'method' as const,
      name: 'onFoo',
      qualifiedName: `${cls}::onFoo`,
      filePath,
      language: 'php' as const,
      startLine: line,
      endLine: line,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    });
    const ctx = makeContext({
      getNodesInFile: (f) => (f === filePath ? [method('Other', 6), method('Multi', 12)] : []),
    });
    const ref = {
      fromNodeId: 'method:not-in-the-index',
      referenceName: `drupal:event-subscriber:${filePath}#onFoo`,
      referenceKind: 'references' as const,
      line: 9,
      column: 0,
      filePath,
      language: 'php' as const,
    };
    expect(drupalResolver.resolve(ref, ctx)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// extract() + resolve() — the #3492 fixture end to end
// ---------------------------------------------------------------------------

describe('event subscribers end-to-end (extract + resolve)', () => {
  it('the issue fixture resolves getSubscribedEvents to onRequest', () => {
    const filePath =
      'web/modules/custom/mymodule/src/EventSubscriber/RequestSubscriber.php';
    const src = `<?php
namespace Drupal\\mymodule\\EventSubscriber;

use Symfony\\Component\\EventDispatcher\\EventSubscriberInterface;
use Symfony\\Component\\HttpKernel\\KernelEvents;

final class RequestSubscriber implements EventSubscriberInterface {
  public static function getSubscribedEvents(): array {
    return [KernelEvents::REQUEST => ['onRequest', 100]];
  }
  public function onRequest($event): void {}
}
`;
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references).toHaveLength(1);

    const methodNode = {
      id: generateNodeId(filePath, 'method', 'onRequest', 11),
      kind: 'method' as const,
      name: 'onRequest',
      qualifiedName: 'RequestSubscriber::onRequest',
      filePath,
      language: 'php' as const,
      startLine: 11,
      endLine: 11,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const classNode = {
      id: generateNodeId(filePath, 'class', 'RequestSubscriber', 7),
      kind: 'class' as const,
      name: 'RequestSubscriber',
      qualifiedName: 'RequestSubscriber',
      filePath,
      language: 'php' as const,
      startLine: 7,
      endLine: 12,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    };
    const ctx = makeContext({
      getNodesInFile: (f) => (f === filePath ? [classNode, methodNode] : []),
    });
    const resolved = drupalResolver.resolve(references[0]!, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved!.targetNodeId).toBe(methodNode.id);
    // The edge runs from getSubscribedEvents to onRequest, so `callers
    // onRequest` now finds the subscriber instead of nothing.
    expect(resolved!.original.fromNodeId).toBe(
      generateNodeId(filePath, 'method', 'getSubscribedEvents', 8),
    );
  });

  it('two classes in one file: the link lands on the subscriber class method', () => {
    const filePath = 'web/modules/custom/m/src/EventSubscriber/Multi.php';
    const src = `<?php
namespace Drupal\\m\\EventSubscriber;
use Symfony\\Component\\EventDispatcher\\EventSubscriberInterface;
use Symfony\\Component\\HttpKernel\\KernelEvents;
class Other {
  public function onFoo(): void {}
}
class Multi implements EventSubscriberInterface {
  public static function getSubscribedEvents(): array {
    return ['a' => 'onFoo'];
  }
  public function onFoo(): void {}
}
`;
    const { references } = drupalResolver.extract!(filePath, src);
    expect(references).toHaveLength(1);
    const method = (cls: string, name: string, line: number) => ({
      id: generateNodeId(filePath, 'method', name, line),
      kind: 'method' as const,
      name,
      qualifiedName: `Drupal\\m\\EventSubscriber::${cls}::${name}`,
      filePath,
      language: 'php' as const,
      startLine: line,
      endLine: line,
      startColumn: 0,
      endColumn: 0,
      updatedAt: 0,
    });
    // File order, as indexed: Other::onFoo comes before Multi::onFoo.
    const nodes = [
      method('Other', 'onFoo', 6),
      method('Multi', 'getSubscribedEvents', 9),
      method('Multi', 'onFoo', 12),
    ];
    const ctx = makeContext({
      getNodesInFile: (f) => (f === filePath ? nodes : []),
    });
    const resolved = drupalResolver.resolve(references[0]!, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved!.targetNodeId).toBe(nodes[2]!.id);
  });
});

// ---------------------------------------------------------------------------
// End-to-end integration test
// ---------------------------------------------------------------------------

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

describe('Drupal end-to-end — route node linked to controller method', () => {
  let tmpDir: string | undefined;
  afterEach(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    tmpDir = undefined;
  });

  it('creates a route→controller edge from routing.yml to PHP class', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-drupal-'));

    // Minimal composer.json to trigger Drupal detection
    fs.writeFileSync(
      path.join(tmpDir, 'composer.json'),
      JSON.stringify({ require: { 'drupal/core-recommended': '~10.5' } }),
    );

    // Module directory structure
    const modDir = path.join(tmpDir, 'web', 'modules', 'custom', 'my_module');
    fs.mkdirSync(path.join(modDir, 'src', 'Controller'), { recursive: true });

    // routing.yml
    fs.writeFileSync(
      path.join(modDir, 'my_module.routing.yml'),
      [
        'my_module.hello:',
        "  path: '/hello'",
        '  defaults:',
        "    _controller: '\\Drupal\\my_module\\Controller\\HelloController::build'",
        "    _title: 'Hello'",
        '  requirements:',
        "    _permission: 'access content'",
      ].join('\n') + '\n',
    );

    // PHP controller
    fs.writeFileSync(
      path.join(modDir, 'src', 'Controller', 'HelloController.php'),
      [
        '<?php',
        'namespace Drupal\\my_module\\Controller;',
        'use Drupal\\Core\\Controller\\ControllerBase;',
        'class HelloController extends ControllerBase {',
        '  public function build() {',
        "    return ['#markup' => 'Hello'];",
        '  }',
        '}',
      ].join('\n') + '\n',
    );

    const cg = CodeGraph.initSync(tmpDir);
    await cg.indexAll();

    // Route node must exist
    const routes = cg.getNodesByKind('route');
    expect(routes.length).toBeGreaterThan(0);
    const route = routes.find((n) => n.name.includes('/hello'));
    expect(route).toBeDefined();

    // Controller method must be indexed
    const methods = cg.getNodesByKind('method');
    const buildMethod = methods.find((n) => n.name === 'build');
    expect(buildMethod).toBeDefined();

    // Edge: route → build method (or class fallback)
    const edges = cg.getOutgoingEdges(route!.id);
    expect(edges.length).toBeGreaterThan(0);

    cg.close();
  });
});
