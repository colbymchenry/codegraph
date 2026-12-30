/**
 * How a synthesized hop reads — what bridged the call, and where it was wired.
 *
 * Static parsing cannot see a handler registered in one place and run in
 * another, so the resolver synthesizes the `calls` edge across it
 * (`provenance: 'heuristic'`, `metadata.synthesizedBy`, and usually a
 * `metadata.registeredAt` wiring site). Whatever prints that hop has to say what
 * bridged it, or the hop reads as a direct call — or as the wrong mechanism.
 *
 * Two surfaces print one. `codegraph_explore` (its Flow section and its
 * dynamic-dispatch links) and the `codegraph_node` trail tag the hop
 * `dynamic: callback via \`subscribe\` @src/store.ts:4`; ContextBuilder's
 * "## Call paths" (`buildContext`, `codegraph context`) writes it inside the
 * arrow, `→[callback via \`subscribe\` @src/store.ts:4]`. Each used to keep its
 * own list, and the shorter one called every synthesizer it did not know —
 * interface dispatch, a C++ override, a redux thunk — an "event". So the
 * wording lives here once, and each surface renders it.
 */

import type { Edge } from '../types';

export interface SynthesizedHop {
  /** What bridged the hop: "callback via `subscribe`", "interface → impl", "redux thunk". */
  summary: string;
  /**
   * What the call-paths rendering adds after the summary — the queue a job runs
   * on, a socket message's direction, what an HTTP hop is; '' when nothing.
   */
  detail: string;
  /** Where the hop was wired up (`file:line`), when the synthesizer recorded it. */
  registeredAt?: string;
}

/**
 * Describe a synthesized (dynamic-dispatch) edge; null for an ordinary static
 * one. A synthesizer not named below still reads as dynamic dispatch, by its own
 * name and with its wiring site — never as a bare call or a borrowed label.
 */
export function describeSynthesizedHop(edge: Edge | null | undefined): SynthesizedHop | null {
  const m = edge?.provenance === 'heuristic' ? (edge.metadata as Record<string, unknown> | undefined) : undefined;
  // Build-specific links are published with the index, independently
  // of the whole-graph synthesis stage that owns synthesizedBy edges.
  const by = m?.framework === 'mpx' ? (m.channel === 'http' ? 'http-client' : 'mpx') : m?.synthesizedBy;
  if (!m || typeof by !== 'string') return null;
  const registeredAt = typeof m.registeredAt === 'string' ? m.registeredAt : undefined;
  const hop = (summary: string, detail = ''): SynthesizedHop => ({ summary, detail, registeredAt });
  const quoted = (value: unknown, otherwise: string): string => (value ? `\`${String(value)}\`` : otherwise);
  switch (by) {
    case 'mpx':
      if (m.via === 'emits' || m.via === 'binds') return hop('Mpx event ' + quoted(m.event, 'handler'));
      if (m.via === 'uses') return hop('Mpx component ' + quoted(m.tag, 'use') + (m.condition === 'loaded' ? ' once loaded' : ''));
      if (m.via === 'placeholder') return hop('Mpx placeholder ' + quoted(m.tag, 'component') + ' while loading');
      if (m.via === 'may_trigger') return hop('Mpx watch may trigger this handler');
      if (m.via === 'registers') return hop('Mpx lifecycle hook');
      if (m.via === 'routes_to') return hop('Mpx page route');
      if (m.via === 'initializes') return hop('Mpx page initialization');
      if (m.via === 'navigates') return hop('Mpx navigation');
      return m.via === 'calls' ? hop('Mpx call') : null;
    case 'callback':
      return hop(`callback via ${quoted(m.via, 'a registrar')}`);
    case 'http-client': {
      const request = `${String(m.method ?? 'GET')} ${String(m.href ?? '')}`.trim();
      return hop(`HTTP ${request}`, " — the client's call onto its own route");
    }
    case 'queue-job':
      return hop(`queue job ${quoted(m.event, 'a job')}`, m.queue ? ` on \`${String(m.queue)}\`` : '');
    case 'event-bus': {
      const what = m.channel === 'socket' ? 'socket message' : 'bus event';
      const direction = m.tier === 'client→server' ? ' → server' : m.tier === 'server→client' ? ' → client' : '';
      return hop(`${what} ${quoted(m.event, 'an event')}`, direction);
    }
    case 'event-emitter':
      return hop(`event ${quoted(m.event, 'an event')}`);
    case 'tauri-command':
      return hop(`Tauri command ${quoted(m.command, 'a command')}`, " — the frontend's invoke onto its Rust handler");
    case 'tauri-event': {
      const direction = m.tier === 'server→client' ? ' → frontend' : m.tier === 'client→server' ? ' → Rust' : '';
      return hop(`Tauri event ${quoted(m.event, 'an event')}`, direction);
    }
    case 'react-render':
      return hop('React re-render via setState');
    case 'jsx-render':
      return hop(`renders ${m.via ? `<${String(m.via)}>` : 'a child component'}`);
    case 'vue-handler':
      return hop(`Vue ${m.event ? `@${String(m.event)}` : 'a template event'} handler`);
    case 'interface-impl':
      // Go: the implementing struct gets the method from a type it embeds.
      if (typeof m.promotedInto === 'string') return hop(`interface → method promoted into ${m.promotedInto}`);
      return hop('interface → impl');
    case 'closure-collection':
      return hop(`runs ${quoted(m.field, 'a collection')} handlers`);
    case 'fn-pointer-dispatch':
      return hop(`fn-pointer ${m.via ? String(m.via) : ''}`);
    case 'goframe-route':
      return hop(`GoFrame route ${m.route ? String(m.route) : ''}`);
    case 'next-proxy':
      return hop(m.matcher ? `Next proxy, matcher ${quoted(m.matcher, '')}` : 'Next proxy, on every request');
    case 'const-alias':
      return hop(`const alias of ${quoted(m.via, 'a function')}`);
    case 'cpp-template-argument':
      // C++: a call through a template parameter; the wiring site writes the argument.
      return hop(`template argument ${quoted(m.argument, 'a class')} for ${quoted(m.via, 'a parameter')}`);
    case 'go-func-field':
      // Go: a call through a struct field holding a function, `d.refreshf(ctx)`;
      // `via` is the field it was copied from, which the wiring site writes.
      return hop(`func field ${quoted(m.field, 'a func field')}${m.via ? ` (set from \`${String(m.via)}\`)` : ''}`);
    default:
      // redux-thunk, cpp-override, gin-middleware-chain, flutter-build, …
      return hop(by.replace(/-/g, ' '));
  }
}
