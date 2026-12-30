# Framework & language coverage — what is done, what is left

**Last verified: 2026-08-29** (Angular row: 2026-10-06; React Router row: 2026-10-19; Vue Router / Nuxt row: 2026-10-22; ASP.NET route nodes: 2026-11-17; Elysia route nodes: 2026-11-18) against the build at that date. Re-verify with the
queries in [Checking this file is still true](#checking-this-file-is-still-true)
before trusting a row; this is a snapshot, not a live view.

This file exists to be read cold. It says, for every framework and language the
README claims, **which of the three pictures it can draw today** and what is
missing from the ones it cannot — so a fresh session can pick up the next piece
without re-deriving the map.

---

## The three axes

A framework's support is not one thing. Three separate facts in the graph
unlock three different pictures, and a framework can have any subset:

| Fact in the graph | Unlocks | Produced by |
|---|---|---|
| **`route` nodes** bound to a handler or component | the **Entry points** tab; an endpoint or page can be a Steps anchor | a framework resolver's `extract()` |
| **`navigates` edges** from the code that sends a user somewhere to the route it names | the **Screens** tab — without a single one, `buildScreens` returns `routed: false` and the tab stays hidden | a resolver's `resolve()` (calls) + a synthesizer (markup) |
| **branch-guard rules** for the language | the `WHEN` label on every arrow, in Steps, Screens and `codegraph_explore`'s Flow section | `src/graph/branch-guards.ts` |

The Screens picture is a pure function of the first two: *any* framework that
produces route nodes and `navigates` edges lands on the tab, with no view code
to write. That is why "add a router" is a small, self-contained job.

---

## Routers — routes AND navigation (done)

Seven. Each reads a literal destination and leaves a computed one, a path no
route serves, and a conditional whose arms disagree unresolved rather than
guessed.

| Router | Resolver | Markup synthesizer | Tests | Validated on |
|---|---|---|---|---|
| Expo Router | `frameworks/expo-router.ts` | `expo-router-synthesizer.ts` | `expo-router.test.ts` | — |
| Next.js | `frameworks/nextjs.ts`, `frameworks/next-proxy.ts` | `next-router-synthesizer.ts` | `nextjs.test.ts`, `nextjs-proxy.test.ts` | next-saas-starter; the proxy (trap 22): next-saas-starter (8 routes), taxonomy (6), ai-chatbot (19), dub's web app (80) |
| React Router | `frameworks/react-router.ts` | `react-router-synthesizer.ts` | `react-router.test.ts` | proshop (44 edges), proshop-v2 (28), react-redux-realworld (22), react-boilerplate (`styled(Link)`), takenote (v5 `<Redirect>`), bulletproof-react (nested `children`, `lazy` routes, `paths.x.path` constants through an app's own tsconfig alias: 0 → 9 named, linked routes), and its `paths.x.getHref(id)` links and `navigate(paths.x.getHref())` calls (0 → 11 navigates). Route tables another file hands the router (`tableRoutes` in `frameworks/react.ts`, trap 13): the ASP.NET Core React template's `AppRoutes.map(… <Route {...rest}>)` on jasontaylordev/CleanArchitecture's `ClientApp-React` (0 → 6 routes, 11 navigates), replaysMike/Binner (0 → 46, 87), GavinLonDigital/RankingApp, GarrettHays/PaydirtPickem, charlessolar/eShopOnContainersDDD; `useRoutes(routes)` from another file and `[...sessionRoutes]` on uilibrary/matx-react (0 → 7, 16), and its `[...materialRoutes]` once the jsconfig `"baseUrl": "src"` import naming it resolved (7 → 21 routes, each bound through `lazy(() => import(…))` to its page, trap 20); codedthemes' `createBrowserRouter([MainRoutes, LoginRoutes])` on berry and mantis (9 and 8 routes, no navigation they can resolve; each bound to its lazily loaded page and its layout since their `baseUrl` / `"*"` imports resolve, where before they named the local `Loadable(lazy(…))` value); a table `.map`ped inside `<Route path="/dashboard">` on RADeveloping/chickadeeinvest; `useRoutes([...])` in place on minimal-ui-kit/material-kit-react (0 → 7, bound through `lazy(() => import(…))` to each page). A table a function returns, handed over through a variable (`const routes = getRouteMap({ … })` in a class's `render()`, then `createBrowserRouter(routes)`; trap 13): Medusa's admin dashboard (0 → 221 routes, each bound to its page, 613 layout edges, 92 navigations newly linked: 60 `navigate()` calls and 32 `<Link>`s; all 821 edges an AST oracle on the TypeScript compiler expects, and no others), Mercur's admin panel (0 → 216; 775 of 775), serenedb's serene-ui (`buildRoutes = () => [...appRoutes, ...loaderRoutes]`: 0 → 4), 22 control repos byte-identical, and a late-file sync equal to a fresh index on both dashboards. Route objects that render `<Outlet />` (`element: <Outlet />`, `Component: Outlet`, a `lazy` loader handing back `{ Component: Outlet }`; trap 14): both dashboards and mercurjs/vendor-panel drop every `layout:Outlet` reference they made (93, 106 and 87 rows, none of which linked anything) and the 13, 5 and 5 layout edges that drew a product's detail page around its variants' pages; React Router's error-boundaries example's `/` becomes its `Layout` page instead of React Router's own `Outlet`; 21 other repos byte-identical, and 2,677 surveyed router files change only by dropping 40 such references. A table behind `useMemo` (trap 13): anotherIlnaz/tg-tt-bot-stage (`useMemo(() => getRoutes(personalAcc), [personalAcc])`: 0 → 12 routes, 16 navigations), dingtalkwukong/bewild-clone (`useMemo(() => buildRoutes(), [])`: 0 → 13, 4) and the-ctrlv/SpaceR (`useMemo(getRoutes, [])` through a `baseUrl` import: 0 → 10, 21), each route bound to the page its table names; EyeSeeTea/training-app, whose builder maps a config into routes, and BANKFORM1, whose route file imports `createBrowserRouter` and so was read already, unchanged, with 25 other repos byte-identical. JSX index routes and layouts (trap 14): proshop-v2's `createRoutesFromElements` (`/` is HomeScreen inside App, not App; 30 layout edges, the `path=''` guards included; Screens 30 → 74 transitions, the guards' redirects drawn from the screens they guard), chickadeeinvest's table inside `<Route element={<DashboardLayout/>}>` (its 4 routes get the layout), React Router 6.29's own examples and tests, refine's 281 examples (one `/` per app, 191 layout edges, 21 new navigations), crwn-clothing, the vanlife course app, volun-mern (105 layout edges, six levels deep), spotify/vispana, react_persist_login, chushi (`path={"agents"}`: 2 → 6 routes), hathor-explorer (`path=""` at the root), cboard, react-router-auth-v6: 578 of 581 new layout edges name a component of an enclosing `<Route>` (vanlife's 3 inherit a default-import resolution bug that already misbinds its pages), 27 of 27 new navigations precise, no navigation lost, 16 control repos byte-identical. Lazy route modules that are barrels (`exportedComponent` in `frameworks/react.ts`): luci-go's milo/ui (`export * from './x'` index files and `export { X as Component }` clauses: 0 → 51 lazy routes linked; the other 40 load a file under `src/build/`, which the default ignore skips, export only a `loader` or a `handle`, or pick a named export in an async `lazy`), Medusa's admin dashboard (all 193 route-map modules resolve through its `export { X as Component } from` barrels), four more apps (9 routes), 16 control repos byte-identical. Lazy loaders that pick their page (`lazyRouteReference` in `frameworks/react.ts`, trap 18): milo/ui's three tabs (`const { TestTab } = await import('…/tabs')`), 20 apps from a GitHub survey of `createBrowserRouter` + `lazy` (636 picked-page edges, each checked against the target file's own export: 467 by name, 169 as its `export default`; 42 routes written with `async lazy()` now indexed, among them React Router's own `lazy-loading-router-provider` example), an AST oracle on the TypeScript compiler agreeing with the text reader on all 2,538 loaders of 876 surveyed router files, a late-file sync equal to a fresh index on 8 of those apps, and 26 control repos byte-identical, among them ghostfolio, whose 30 Angular lazy routes stay Angular's with React detected in the same project. Barrels that pass on a page they import (`import { UserLayout } from './UserLayout'; export { UserLayout }`, `import Login from './Login'; export default Login`; `exportedComponent` follows the import): Arshia76/DigiShop.Frontend (0 → 27 route and layout edges), 49 other repos byte-identical; `export default withAuth(Page)` is followed nowhere. A page in a folder below the barrel's (`pages/Home/index.tsx` behind `@/pages`) whose route failed waits under the barrel's module key (`module:pages`), which the page's own keys never give: a sync that adds the page, or gives it a definition, walks up the import edges to the barrels that pass it on (`reopenReferencesThroughBarrels` in `resolution/module-importers.ts`) and re-opens what waits under theirs. A late-file sync on DigiShop then equals a fresh index (13 of its routes stayed unlinked before), and 27 other repos sync exactly as before. A name the route file declares itself (trap 19), such as a lazy page or layout, a `Loadable(lazy(…))` or an `observer(…)` value, binds to what that declaration renders wherever the file uses it, in routes, layouts and JSX alike: outline (+31 edges, 7 moved off another file's namesake or onto the screen a lazy declaration loads), mastodon (+20, 9 moved: `lazy(() => import(…).then(({ Emoji }) => …))` values and `let Emoji` locals had gone to other files' components), SigNoz (+7, 4 moved), excalidraw (+3, 1 moved: the Next.js example's `<Excalidraw>` was the docs site's), bulletproof-react (+6), material-kit-react and create-t3-turbo (+1 each), with matx, mantis, proshop, next-saas-starter and berry byte-identical |
| TanStack Router | `frameworks/tanstack-router.ts` | `tanstack-router-synthesizer.ts` | `tanstack-router.test.ts` | TanStack's own examples, counted (trap 24): `basic` and `basic-react-query` (5 routes, 6 edges each), `kitchen-sink` and `kitchen-sink-react-query` (11 routes), the Solid twins of each; fastapi-template frontend |
| Vue Router / Nuxt | `frameworks/vue-router.ts` (Nuxt file routes: `nuxtResolver` in `frameworks/vue.ts`) | `vue-router-synthesizer.ts` | `vue-router.test.ts`, `nuxt-navigate-to.test.ts` | vue-realworld (23 edges); vue-element-admin (62 routes), vue-admin-template (14), vben (192), halo console (34) — named tables, module files, `children` + layouts; Nuxt: mealie, elk, nuxt/movies. Nuxt's `navigateTo` (trap 21): mealie 13 of its 14 calls, nuxt.com 17 of 24, elk 9 of 10 outside the plugin that declares its own, atidone 2 of 2, pages and route middleware alike; the rest are computed, an API endpoint (`{ external: true }`), or a page of a Nuxt layer (`extends: ['./layers/nuxi']`), whose pages sit in a route table of their own. nuxt/ui's docs: 0 of 4, two computed and two whose only page is a catch-all (`[...slug].vue`, named `*slug`) or an optional parameter (`[[tag]].vue`, `:tag?`), which `matchRoute` doesn't read yet, for markup links either |
| SvelteKit | `frameworks/sveltekit-router.ts` | `sveltekit-synthesizer.ts` | `sveltekit-router.test.ts`, `sveltekit-route-names.test.ts` | sveltekit-realworld (31 edges); shadcn-svelte and skeleton (`(group)` layouts: 13 and 23 edges), svelte.dev (74), kit's test apps (47) |
| Angular | `frameworks/angular-router.ts` | `angular-template-synthesizer.ts` | `angular-router.test.ts` | angular-realworld (31 edges, 18 renders, 32 bindings), Ghostfolio (189 edges, 170 renders, 215 bindings), ngx-admin (routes and renders; its menus are config; 13 bindings), CleanArchitecture's `src/Web/ClientApp` (signals; 12 bindings), angular-spotify (Nx libs behind barrels: 14 routes), jira-clone (class-constant paths, mount-only redirects), jhipster (60), ionic-conference (18), Angular-JumpStart (18) |

Shared machinery all seven use, in `frameworks/expo-router.ts`: `RouteTable` /
`RootedRouteTable`, `routesForFile`, `addRouteTo`, `matchRoute`, `appRootFor`,
`parseHrefExpression`, `readHrefViaLocal`, `nthArgumentText`, `readStringAt`,
`toHref`. Plus `pageForHref` in `frameworks/nextjs.ts` (framework-agnostic
despite where it lives) and the object-literal walker in
`frameworks/object-literal.ts`.

Angular is the one whose markup is not indexed: a component's template is a
`templateUrl` file (or an inline `template:` string) read at synthesis time,
which also yields the component tree (`<app-foo>` by element selector) — the
edge a navigation in a child component rides to its screen. A `routerLink:`
field written in a component's class (a tab bar's or a menu's config, bound
in a loop elsewhere) counts as a link from that component. An event binding
(`(click)="save()"`) is a `calls` edge from the component to its own method
carrying `metadata.trigger`, which Steps uses in place of reading a trigger
at the edge's line (the binding is in the template, not the source there).
A property binding, an interpolation, a structural directive or a
control-flow block that calls one of the component's own members
(`[name]="icon()"`, `{{ label() }}`, `*matRowDef="let row; columns:
displayedColumns()"`, `@if (loading())`, `@let total = price();`) is a
`calls` edge too (`angular-binding`, the binding as `via`), with no trigger:
it runs when the template renders, so Steps folds it into the screen rather
than drawing a handler the user fires — a trigger there drew `computed`
signals as user actions. A member read without a call counts only when it is
method-kind: a getter is called, a method handed to a child
(`[displayWith]="displayFn"`, `trackBy: trackById`) is a `references` edge
with `fnRef`, and a field a call filled (`days = Array.from(…)`) a plain
`references`. A property read (`[value]="title"`) links nothing, as in
TypeScript, which records no property reads either; on angular-realworld,
ngx-admin, Ghostfolio and CleanArchitecture it would have added four times
the edges and taken nothing off the Dead code list, which never asks about
properties. A pipe, an object key, a
microsyntax key (`of`, `trackBy:`, `index`), a template's own names (`let
item`, `as user`, `#ref`, `@let x`, `let-row`) and a commented-out binding
link nothing. A route with
`children` is a layout: its component carries a `references` edge marked
`layout: true` from each screen nested in it, and `routeLayouts` in
`route-roots.ts` gives Screens every screen a layout serves. Known limits: a
route with a custom `matcher` has no static address, a relative navigation
(`relativeTo`) is left unresolved, an edit to a template file alone is
picked up at the next sync of any source file (templates are not watched), a
member a component inherits from a base class is not linked from its
template, and a template's local hides a same-named member for the rest of
the template rather than only inside its block.

---

## Server-to-page data boundaries (outside the three axes)

A framework that hands a page its data with no schema between them leaves a
contract no call or import draws. These passes add none of the three facts
above — no route, no `navigates` edge, no `WHEN` — so no tab depends on them;
they put the contract in the graph, for impact and for finding a dead half.

| Framework | Resolver | Synthesizer | Tests | Validated on |
|---|---|---|---|---|
| Inertia (Laravel, Rails, Phoenix) | `frameworks/inertia.ts` — a `property` node per literal top-level key of a render call's prop map (`Inertia::render` / `inertia()`, `render inertia: …, props:`, `render_inertia`, piped or not) | `inertia-prop-synthesizer.ts` — a `references` edge from each symbol of the page component that reads the prop, in the server's spelling or Phoenix's camelized one | `inertia-prop-boundary.test.ts`, `inertia-props.test.ts` | inertiajs/pingcrm (Laravel + Vue: 7 of 7 pages rendered with props linked, 11 props, all read, 29 edges), ledermann/pingcrm (Rails + Vue: 10 of 10, 18 props, all read, 40 edges) |

How it stays cheap, which is what a review of the first version asked for:
the pass is skipped unless the project has PHP, Ruby or Elixir files and
returns at once unless a manifest (`composer.json`, `Gemfile`, `mix.exs`,
`package.json`, at the root or below it) names Inertia — the same `detect` the
resolver uses, the way the Next.js link pass asks `nextjsResolver.detect`. Page
components are found through one index of every file below a `pages/`
segment, built once from the file list, and each page's identifiers are read
once whatever its number of props.

What decides a consumer: the innermost symbol holding the occurrence, unless
any symbol holding it is a type-level declaration (`interface`, `type`, trait,
protocol). TypeScript interface members are nodes of their own, so the
innermost node of a field declared in `interface Props` is the member — a
`property` — and without that rule every typed prop would look read.

Not read yet: a page name that is not a literal; a prop map built elsewhere
and passed by name (`render inertia: 'X', props: props_for(x)`); shared props
(`Inertia::share`, `inertia_share`, `assign_prop`), which every page receives
and no render call writes; keys of a nested map, deliberately, since those are
often data rather than schema; and a page resolved through a custom `resolve` that does not use a
`pages/` directory.

---

## What is left

Ordered by cost-to-value. Each row says what is missing, not merely that
something is.

### 1. Astro — the last web framework with routes but no navigation

**Has:** `src/pages/` file routes (`.astro` pages + `.ts` endpoints,
`[param]`/`[...rest]`), in `frameworks/astro.ts`.
**Missing:** `navigates` edges. Astro is an MPA — navigation is a plain
`<a href="/about">`, plus `Astro.redirect('/x')` in frontmatter and
`redirect` entries in `astro.config`.
**Size:** smallest job on this list. `sveltekit-synthesizer.ts`'s
`svelteKitLinkEdges` is the same pass over the same tag against a different
table; the resolver half is one `Astro.redirect` reader.
**Validate on:** any `withastro/astro` example, or the Astro docs site.

### 2. Server-rendered frameworks — a redirect is a transition, not just a response

**Sixteen frameworks** have route nodes and no navigation: Django, Flask,
FastAPI, Express, Elysia, NestJS, Laravel, CodeIgniter 3, Drupal, Rails, Spring,
Play, Gin/chi/gorilla, Axum/actix/Rocket, ASP.NET, Vapor.

Be precise about what is missing. `redirect_to`, `HttpResponseRedirect`,
`res.redirect`, PHP's `redirect()` are **already recognised as `response`
effects** (`ui-server/api/effects.ts`), so they draw as a box in the Steps
picture. What is missing is the edge to the page they name — so two pages never
connect on the Screens tab.

For a pure API this is correct and nothing should change: an endpoint is not a
screen. It matters for the **server-rendered** half, where a classic MVC app
gets no Screens picture at all today:

| Framework | The destination to read | Why it is harder than a client router |
|---|---|---|
| Rails | `redirect_to :dashboard`, `redirect_to users_path` | destinations are named helpers (`*_path`/`*_url`) generated from `routes.rb`, not literals |
| Django | `redirect('profile')`, `reverse('profile')` | same — a route *name*, like Vue's `{ name }`, which `vue-router.ts` already shows how to index |
| Laravel | `redirect()->route('home')`, `->view()` | route names again |
| CodeIgniter 3 | `redirect('users/show')` | a controller path, which `routes.php` or the convention maps to a route |
| Elysia | `redirect('/login')` in a handler that renders pages (ConvertX) | a literal path, but often behind a computed base (`` `${WEBROOT}/login` ``), and `redirect` comes destructured from the handler's context, not from an import |
| Spring | `"redirect:/x"`, `RedirectView` | a literal inside a string return value |
| ASP.NET | `RedirectToAction("Index", "Home")` | controller + action pair, not a path — needs the route table's reverse mapping |
| Flask | `redirect(url_for('profile'))` | nested call; the name is `url_for`'s argument |

The Vue name-index (`VueAppRoutes.byName`) is the closest existing precedent for
all of these.

**ASP.NET's route nodes** (`frameworks/aspnet-routes.ts`, #2905) read attribute
routing as ASP.NET Core builds it: each controller's own `[Route]` templates, all
of them, or else the nearest base class's (one in another file is read in
`postExtract`, `inheritedControllerRoutes`); `[HttpGet]` … `[HttpOptions]` with or
without a template, `[AcceptVerbs]`, an action's own `[Route]` (it takes the verbs
of the verb attributes that name no template, or serves `ANY`), several
attributes in one `[…]`, `/` and `~/` templates that stand alone, and the
`[controller]`, `[action]` (`[ActionName]`, or the method without `Async`) and
`[area]` tokens. Validated on eShopOnWeb (25 of 48 routes renamed, from
`/[controller]/[action]` to `/Manage/MyAccount` and so on),
modular-monolith-with-ddd (14 renamed, 11 new from `[HttpGet("")]` and
`[HttpPut] [Route("…")]`) and jellyfin (its 26 controllers that declare no
`[Route]` take `[Route("[controller]")]` from `BaseJellyfinApiController`:
`/{itemId}/stream` became `/Audio/{itemId}/stream`). Preprocessor lines between
an attribute and its action are skipped. Not read yet:
conventional routing (`MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}")`),
so a verb attribute with no template in a controller that has none anywhere
still names `VERB /`; a template written as a constant (`[HttpGet(ApiRoutes.List)]`);
an attribute-routed controller's actions that carry no routing attribute; and a
base class's second template.

**Elysia's route nodes** (`frameworks/elysia.ts`, #3255) read the chains Elysia
registers routes with, from `new Elysia(…)`, from a name bound to one
(`app.get(…)` as a statement), and from a parameter typed `Elysia` (a functional
plugin, `(app: Elysia) => app.get(…)`): `.get` … `.connect` and `.all`,
`.route('TRACE', …)` with any verb, and `.ws()` as `WS`. A route is named by its
path within its file in Elysia's own order, the instance's literal `prefix`, then
each `.group()` prefix (with or without a hook object; `.guard()` adds none),
then its own path, which keeps Elysia's `:id`. `postExtract` puts each exported
instance under the prefix of the `.use()` that mounts it, composed down the mount
tree across files: an imported instance, through barrels, a functional plugin or
a factory call, `import('./x')`, a binding that holds one
(`const auth = on ? (await import('./auth')).default : null`), each plugin of a
`.use([…])` array, and a plugin named as a `.group()`'s callback. A test suite's
own `new Elysia().use(plugin)` mounts nothing; an instance mounted at two
prefixes keeps its in-file names. The handler is the first argument after the
path that is not an object literal (Elysia 1 writes the hook object after the
handler, Elysia 2 before it): a named one is a `references` edge, an inline one
lends the route its calls, as Express's does, read from code only, never from a
string's text, and leaving out a bare call of the handler's own parameters
(`({ close }) => close(1000)`) and a method an options object defines
(`AI.ask({ onFinish() { … } })`). Validated on itsaplan's API (555 routes),
appboard_backend (264, its controllers `.use()`d inside `.group('/api', …)`),
ConvertX (24, plus 7 in its tests), PlanningSup (15), lufin (9), elysiajs/arona
(4, Elysia 2), Elysia's own `example/` folder (185, where Express's content scan
had named 10 of them wrongly), and two apps with named handlers (8 and 8): every
string-path registration read but three, nothing changed in any graph but the
routes and the edges from and to them, and express, gin and flask
byte-identical. Not read yet: a
function handed the app untyped (itsaplan's `mountMcp(app: any)`, those three), a
factory's `prefix` parameter
(`(prefix) => new Elysia({ prefix })`), a computed path or prefix
(`prefix: WEBROOT` is left out), `.mount()`, and Eden Treaty clients
(`api.users({ id }).get()` has no path string for the cross-tier pass to read).

### 3. Native UI — no route nodes at all

| Platform | Routes would come from | Navigation would come from |
|---|---|---|
| SwiftUI | `NavigationStack(path:)`, `.navigationDestination(for:)` | `NavigationLink(value:)`, `path.append(…)` |
| Jetpack Compose | `NavHost { composable("route") { … } }` | `navController.navigate("route")` |
| Flutter / Dart | `MaterialApp(routes: {…})`, `GoRouter([...])` | `Navigator.push`, `context.go('/x')` |

All three are named in `scripts/try-repo.sh`'s presets as not modelled
(`icecubes`, `nowinandroid`). Compose and go_router are the most tractable —
both name routes with string literals, which is the same shape every router
above reads.

### 4. ArkTS / HarmonyOS — closest to done of anything here

**Has:** the hard half already. `arkuiRouterEdges` in
`callback-synthesizer.ts` resolves `router.pushUrl('/pages/Detail')` to the
target page struct.
**Missing:** it emits a **`calls`** edge and no `route` node, so it never
reaches the Screens tab.
**Size:** an edge-kind change plus route nodes for `pages/` entries — no new
analysis.

---

## Languages

All ~30 languages in the README have full structural extraction; nothing is
outstanding on that axis. The gap that is language-shaped is the **`WHEN`
label**.

**Guard rules exist** (`RULES_BY_LANGUAGE` in `src/graph/branch-guards.ts`) for:
TypeScript, TSX, JavaScript, JSX, Swift, Python, Java, Kotlin, C#, Go, C, C++,
Objective-C.

(Metal and CUDA parse **as** C++ and ArkTS does **not** parse as TypeScript, so
the first two inherit the C rules and the third has none.)

**No rules** — boxes draw, arrows carry no condition, and no arguments or
trigger labels are read: PHP, Ruby, Rust, Scala, Dart, Erlang, Lua, Luau, R,
Solidity, COBOL, CFML, VB.NET, Nix, Terraform, Pascal/Delphi, Liquid, Razor,
Twig, ArkTS, and the `.svelte` / `.vue` / `.astro` template languages.

A language with no rules yields **nothing**, never a wrong label — that is the
design, so an absent row here is a missing feature, not a bug.

**Ruby and Rust sting most**: both have server frameworks in the README's table
(Rails, Axum/actix/Rocket), so their Steps pictures draw responses and database
calls with no conditions on any arrow. `scripts/try-repo.sh`'s `bookstack`
preset says exactly this for PHP.

---

## Traps a new router will hit

Each of these cost real debugging time; they are not hypothetical.

1. **A `references` edge cannot cross a language family.** `applyLanguageGate`
   in `name-matcher.ts` filters `references` candidates to
   `sameLanguageFamily`, so a `.js` router config can never name a `.vue`
   component — it silently binds to a same-named `.js` function in a store
   instead. Bind a route to its component with **`calls`**, which
   `route-roots.ts` reads as "the page a screen file exports".
2. **One address, one screen.** A layout and the index route beside it resolve
   to the same path (`+layout.svelte` vs `+page.svelte`, `dashboard.route.tsx`
   vs `dashboard.index.tsx`, `_auth.invoices.tsx` vs `_auth.invoices.index.tsx`).
   Emitting both puts one address on the map twice. Decide **per file** — the
   sibling is not visible at extraction time.
3. **The route table must be per app.** A repository with two apps has two `/`
   and two `/login`; a global table hands the address to whichever was indexed
   first. Measured at **82% of navigations pointing into a different app** on a
   477-app monorepo before `RootedRouteTable` / `routesForFile`. The `roots`
   list decides only *whether* to resolve.
4. **Read fields from the object, not from a window around one.** A Vue route's
   `name` is written above its `path`, so a text window handed every entry its
   predecessor's name — silently, for every route in the file. Use
   `frameworks/object-literal.ts`.
   A lazy view binds by the FILE it imports, never by the import's last
   segment: vue-element-admin's views are all `…/index.vue`.
   Nuxt's `pages/` convention belongs to a Nuxt app only — a plain Vue app's
   `pages/` folder (halo's console) holds components a router config names.
5. **A receiver is required for a generic verb.** `push` and `replace` are two
   of the most common method names in JavaScript; claiming a bare one puts every
   `paths.push('/tmp/x')` one string-match away from a route.
6. **One component can be several screens.** A listing rendered at `/`,
   `/search/:keyword` and `/page/:n` is one component and three addresses;
   `screenOfComponent` maps a component to **every** route it serves, and
   `collapseSharedChrome` counts distinct screen COMPONENTS, not addresses —
   counting addresses collapsed one component's four routes into an origin and
   took the navigation away from all of them.
7. **A destination can name several routes.** `parseHrefExpression` returns
   one `HrefLiteral` carrying `alternates`, and `destinationsForHref` turns it
   into one `{ node, href }` per arm. A synthesizer emits an edge apiece; a
   resolver puts the first on the `ResolvedRef` and the rest in `alsoTargets`,
   which `createEdges` fans out — the reference still resolves ONCE, so the
   pipeline's cleanup and counts are untouched. Label each edge with the arm
   that named it, or an edge points at one route while naming another's path.
8. **Read markup with the same reader as calls.** A synthesizer that peeks at
   the first character of `to={…}` misses every conditional and template the
   `push(…)` path handles. Use `parseHrefExpression` on the balanced brace
   contents.
9. **A condition is read the same way for markup as for a call.** The Screens
   walk used to skip the `when` on any synthesized edge, so every
   `<Link to>` read as *always* while the `push()` beside it carried its guard.
   The reader works fine at a markup site — a JSX `{step1 ? <Link/> : …}` is a
   ternary like any other — and the site's own verb (`link`, `a`) is the honest
   label; `return` belongs only to an edge whose destination came from
   elsewhere, which is what `registeredAt` pointing at another line means.
10. **A route is not always a screen.** The Screens picture is about
   navigation, so it draws only routes named by a path; a route named with the
   HTTP method that reaches it is an endpoint and belongs on Entry points. Nuxt
   is the exception that names an endpoint like a page (`/api/users` from
   `server/api/`), and is excluded by file path.
11. **Detection runs before any file is indexed.** `declaredDependencies` caches
   per file-count for exactly this reason — an earlier version cached the empty
   pre-index answer and every framework whose dependency lived one directory
   down stayed undetected.
12. **An app's manifest can sit three or more levels down.** An ASP.NET
   solution keeps its single-page app in `src/Web/ClientApp/`, and prometheus
   keeps its React apps in `web/ui/mantine-ui/` under a workspace root at
   `web/ui/` that declares only tooling. `declaredDependencies` reads the root
   and the first two levels, then gives the slots left to the directories
   above JS/TS code, shallowest first. Read only two levels deep, Angular
   Router never ran on jasontaylordev/CleanArchitecture, and every
   template-bound handler there was listed as dead code. A new detector that
   gates on a dependency should ask `dependsOn`, not read a `package.json`
   itself, so it sees the same manifests every other detector does.
13. **A route table can be named only by another file.** The ASP.NET Core
   React template keeps its routes in `AppRoutes.js`, a file that never names
   the router, and renders them from `App.js` with `AppRoutes.map(({ element,
   ...rest }) => <Route {...rest} element={element} />)`; codedthemes' admin
   kits put one route object per file and list them in
   `createBrowserRouter([MainRoutes, LoginRoutes])`. Read on its own, such a
   file cannot be told from a menu's `{ path, element }` list, and per-file
   extraction cannot see the file that hands it over, nor run again when that
   file changes. So React keeps those routes in the cross-file pass
   (`FrameworkResolver.crossFileNodes`, reconciled in `runPostExtract` on every
   index and sync, removals included): it starts from the files that import
   React Router, takes only a `useRoutes` / `create*Router` argument or a
   `.map` whose callback renders a `<Route>` from the item's own fields
   (`{...route}`, `{...rest}`, `path={route.path}` — never
   `path={r.layout + r.path}`), follows the import to the table and the tables
   it names in turn, and owns its routes by id (`…:table:<path>`). One limit
   it shares with every router: a table rendered by a component that is
   itself mounted under another file's `<Route path="/admin/*">` reads as if
   at the root. A sync that changes such a route resolves the calls it can
   answer again (16), as for any other route. A variable that holds a call's
   result stands for the table the function returns: Medusa's `const routes =
   getRouteMap({ … })` inside a class's `render()`, `export const routes =
   buildRoutes()`, `export default buildRoutes()`, `await loadRoutes()`. Which
   declaration a name means is the one in scope where it is used, decided by
   the graph's functions: another function's `const routes = getMenu()` is
   that function's own, and an exported name is a top-level one. A
   function-local declaration has no node, so the declarations are read from
   the text and only the scope comes from the graph. What the function's
   parameters bring in (Medusa's `...coreRoutes`, from plugins) is the
   caller's to fill and stays unread. What a function returns is every
   `return` of its own, an early `if (!user) return [];` and each branch
   alike, and never one of a function written inside it: the first `return
   [` anywhere in the body was a `.forEach` callback's `[]` in
   devanshthakker15/BANKFORM1's `generateRoutes`, and could be a helper's
   menu. A function that returns another's table (`return buildRoutes()`) is
   followed, and so is `useMemo` (`useMemo(() => getRoutes(user), [user])`,
   `useMemo(getRoutes, [])`). The body is scanned as text, so a quote right
   after a word is JSX text's apostrophe (`<p>Don't</p>`), not a string.
14. **An index route is at its parent's address, so it needs that address
   written down.** `<Route index element={<Home />} />` inside `<Route
   path="/" element={<Layout />}>` is the page at `/`, and Layout is the
   layout of every route nested in it (trap 2: emitting Layout as a second
   `/` page drew the app's chrome as the home screen and its header's links
   from `/` alone). A `<Route path>` with no element only groups its children
   and yields its address the same way. But a `<Routes>` inside a component
   is mounted wherever another file's `<Route path="shop/*" element={<Shop
   />}>` puts it: read as `/`, crwn-clothing's `Shop` index made a second
   home page. So an index route at the top of a `<Routes>` is read only
   inside the router itself (`createRoutesFromElements(…)`, `<BrowserRouter>`),
   and one under a path the file does not spell out (`path={paths.agents}`)
   not at all; `path={"agents"}` is spelled out. Reading what an element
   renders has three traps of its own: skip elements written in an attribute
   unless the attribute hands over a page (`component`, `element`, `page`) —
   `<Suspense fallback={<Loader />}>` bound fifteen routes of one app to the
   spinner; trim the line break Prettier writes after `element={`, which hid
   every long element; and read `<Outlet />` as rendering nothing of its own,
   in a route object too (`element: <Outlet />`, `Component: Outlet`, a `lazy`
   loader handing back `{ Component: Outlet }`), as a route with no element
   renders one: taking it for the page made every route inside a
   `layout:Outlet` that links nothing, and a loader returning it fell back to
   the module it loads for its `loader`, drawing Medusa's product page around
   its variants. Such an object is still a route at its own address, inside
   the layouts around it, unless a page inside claims the address or it sits
   at its parent's (`path: ''`), where it only groups its children.
   Version 5's `<Route path="" component={NotFound} />` is a catch-all, not
   the page at its parent's address. A table written in another file and
   mapped inside a `<Route element>` gets no layout edge: the layout's name
   would be looked up in the table's file, and the cross-file pass compares
   only route names, so a changed layout would never reach the table's routes.
15. **`resolve()` sees only references written in the framework's own
   languages** (`getResolvingFrameworks`): Express's `logger` middleware rule
   once took etcd's Go `*zap.Logger` result types for a method. A navigation
   written in markup (`.svelte`, `.vue`) needs that language in `languages`.
   A resolver that reads a language it extracts nothing from lists it in
   `resolveLanguages` instead — Svelte's `$lib/…` imports in `.ts` route
   modules, ASP.NET's Razor `@model` — because widening `languages` also runs
   `extract()` on those files. `claimsReference()` is asked of the same
   frameworks. It used to be asked of every detected one, because protobuf's
   C++ `::_pbi::…` calls got past the name pre-filter only on the Swift ↔
   Objective-C bridge's claim of any name with a `:` in it. The pre-filter
   now reads a leading `::` as the global scope.
16. **A navigation call waits for a route, not for a name.** A call indexed
   before its route existed is parked as failed (or bound to a catch-all, a
   parameter route, the other arm of a conditional), and sync revisits a
   failed reference only by matching its last name segment against the names
   the synced files define — never `push` or `navigate`. Set the resolver's
   `navigation`: `tails`, the method names its calls end in, and `scope`, the
   apps whose calls one of its routes can answer (its own app's table, or every
   file for a table the whole project shares). A sync that adds, removes or
   renames a route — a cross-file table route included — then resolves those
   calls again, failed or not; without it the synced index keeps an answer a
   full index does not have. `sync-navigation-retry.test.ts` runs all seven
   routers through it, and asserts each router's calls end in a declared tail.
17. **A sync revisits a resolved route only by the names it carries.** A route
   that renders a same-file `const Docs = lazy(() => import('./pages/Docs'))`
   binds to the component that module exports, and to the declaration while
   the module is missing or exports none (`declaredComponent`). The reference
   resolved, so the failed-ref retry never sees it, and the rebind of the
   names a sync defines (CG-33) reaches it only when the module's component
   is named like the declaration: on minimal-ui-kit/material-kit-react,
   `/user` stayed on its `UserPage` declaration after `src/pages/user.tsx`
   (`Page`) came back. A router whose `resolve()` reads modules' content to
   answer a route says which ones (`FrameworkResolver.lazyModules`), barrels it
   follows included, and a sync that adds or edits one of them puts the
   route's reference back for its resolution sweep. The same holds for the
   JSX a component renders: a sync that adds a component redraws the
   `jsx-render` edges, since a tag in a file it never touched may name it.
   A route whose reference FAILED waits under the key of the module it names
   (`module:pages` for `@/pages`), and a page in a folder below that barrel
   (`pages/Home/index.tsx`) gives only its own folder's and stem's keys. So a
   sync that adds a file, or gives one a definition, walks up the import
   edges to the barrels that pass it on and re-opens what waits under their
   keys (`reopenReferencesThroughBarrels`, after the failed-ref retry made the
   barrel's import edge into the added file).
18. **A lazy loader is code, and its page is what it hands over.** A React
   Router `lazy` resolves to the route's properties, so `const { TestTab } =
   await import('./tabs'); return { Component: TestTab }` renders `TestTab`,
   not the module's default export; reading the first `import('…')` in the
   loader linked luci-go's tab routes to nothing and other apps' routes to
   another page of the same module (`lazyRouteReference` in
   `frameworks/react.ts` follows the loader's bindings to its `Component`, or
   the one lazily imported export its `element` shows past a guard). The
   picked export is named the way Vue Router and Angular name a lazy
   component, `import:<path>#<export>`, so sync's module-tail retry covers it
   (`MODULE_REFERENCE`), but React is registered before both of them: it
   answers only references a React route makes (`isReactRouteRef`: tsx or jsx,
   which Vue's and Angular's route references never are), or it takes theirs
   first, as an Angular app with React in a `package.json` would let it.
19. **A name a file declares is that declaration, wherever the file uses it.**
   JavaScript scoping makes `<RegisterPage />`, a route's `element:
   <RegisterPage />`, a `layout:` and a TSX type all the `const` the file
   declares under that name, so every one of them asks `declaredComponent`
   first (Pattern 1 of `reactResolver.resolve` for any PascalCase reference,
   `layoutComponent`, and the `jsx-render` synthesizer's `jsxChild`), and the
   lookup by name runs only for a file that declares no such value. A value is
   no component node: the lookup by kind skipped it and took a lone
   same-named component anywhere, so mantis's vite app rendered its Next.js
   app's `RegisterPage`. What the value renders is read from its initializer
   (`valueLoader`, by `loaderValue`): the module a lazy loader loads or the
   export it picks, in either branch of a conditional (SigNoz's `IS_DEV ?
   React.lazy(…) : null`); the function it wraps (`observer(function
   Settings() {…})`, SigNoz's `React.memo(TableBody, areEqual)`, mastodon's
   `forwardRef(ComboboxWithRef) as {…}`); else the
   declaration itself (`const DialogPortal = DialogPrimitive.Portal`,
   `createContext(…)`). A module whose default export is `observer(Login)`
   hands over `Login` (`defaultExportedName`). A tag's edge now depends on the
   modules the file's lazy values load, so those are synthesis inputs
   (`lazyValueModules`): a sync that gives one its default export redraws the
   tag, as a fresh index would draw it. A component node minted for a wrapper
   with no render function of its own (outline's `styled(ActionButton).attrs(…)
   <Props>\`…\``, `memo(Button)`) renders the component it wraps, with no tag to
   read: `wrappedComponentName` reads the name off the declaration, and the
   `jsx-render` synthesizer binds it as `jsxChild` binds a tag, but only where
   the file binds the name itself, by a declaration or an import of a project
   module (`wrappedChild`). bigbluebutton imports through Meteor `/imports/…`
   paths no resolver follows, and a guess among its dozens of styled `Icon`s
   and `FlexColumn`s was wrong every time. A file that declares such a wrapper
   is a synthesis input even with no markup.
20. **An import that looks like a package can be a path.** Create React App
   and Vite admin templates (berry, mantis, matx) set `"baseUrl": "src"` or
   `"paths": { "*": ["./src/*"] }` in a jsconfig and write every cross-file
   import as `layout/MainLayout` or `pages/auth/Register`. Taken for npm
   packages, those imports linked nothing: a route table imported that way
   was never read, and a `lazy(() => import('views/x'))` route bound to the
   local `Loadable(…)` value instead of its page. The import resolver now
   reads such a specifier through the importing app's own config and binds it
   only to an indexed file (`fileExists` also answers for folders and
   `node_modules`). A package that app's `package.json` declares, or a Node
   built-in, never reaches a project module that way, only a `.d.ts` the
   project keeps for it (`"*": ["./typings/*"]`, as tsc reads it). A route
   resolves its lazy module as TypeScript whatever the file is written in,
   which is why the TypeScript extension list probes `/index.jsx` last.
21. **A navigation call named like a function must not fall back to one.**
   Nuxt auto-imports `navigateTo`, so a call to it is written bare, with no
   import to say where it comes from. When Vue Router can't read where it goes
   — a computed destination, a path no page serves, an external URL — the
   reference would reach the name matcher, which links any project function
   of that name: elk declares a `navigateTo` of its own inside a plugin. The
   Vue resolver used to sink every `navigateTo` into an edge to its caller,
   which hid the navigation too, and which sync never revisits (trap 16).
   `FrameworkResolver.ownsReference` names the references a framework answers
   alone: `nuxtResolver` owns a bare `navigateTo` that no declaration or
   import in the file binds, and one no router links stays unresolved, so a
   sync binds it when its page appears. An absolute URL is no path of the app:
   Vue Router's call reader keeps only destinations that start with `/`, as
   its markup reader does.
22. **What runs before a route has no import to it.** Next wires its proxy
   (`proxy.ts`, `middleware.ts` before 16) by file name and `config.matcher`,
   so `nextProxyEdges` draws a `calls` edge from each route the matcher accepts
   to what runs there. `calls` because that is what `callers` and Flow ride: a
   route stands for a request arriving, and the proxy is the first thing that
   request runs. `decorates` reads as well, and leaves the proxy with no callers
   and every flow stopped at the route. `routeRoots` skips these edges, since
   they don't say where the route's own code starts, and so does the Screens
   walk (`arrivesFromAnotherContext`): walked backwards from a redirect in the
   proxy, 30-odd routes are more callers than it takes, and the navigation was
   dropped. Screens stays byte-identical on all four apps.
   Two things decide whether this reaches real apps at all. About two thirds of
   real matchers are a negative lookahead (`/((?!api|_next/static).*)`), which a
   reader of literal paths links nothing from, and about a third of real
   proxies are a wrapped default export (`export default clerkMiddleware(…)`),
   which has no node, so the edge goes to the file, where the wrapper's calls
   are recorded. `compileMatcher` builds its regular expression from the parts
   it recognizes and never from the entry's text: `new RegExp()` on a pattern
   in an indexed repository could hang the index. Checked against path-to-regexp
   on the 344 entries of 157 real proxies: 339 read, all agreeing on 27
   addresses, and 5 left unread, which link nothing.
23. **Two readers, one registration.** Express's reader takes `app.get('/x', …)`
   wherever the receiver is named `app` or `router` (or is shown to be an app
   or a router, trap 25), and an Elysia `.group()`
   callback's parameter usually is: on Elysia's own examples, where Express is
   detected by its content scan, it named `GET /ok` a route Elysia serves under
   `/v2`. A file that imports Elysia or makes an instance is the Elysia
   resolver's, and Express reads no route in it. Elysia's own reader starts only
   at an instance, a name bound to one or a parameter typed `Elysia`, so a
   `db.query(…).get('/x')` or `headers.get('origin')` beside a route is no route.
24. **A parent the scan does not read empties the whole tree, and says
   nothing.** A code-based TanStack route's address is composed through
   `getParentRoute` up to the root. The root was read only as
   `createRootRoute({ … })`, so a root written `createRootRoute()`, or with its
   context's type, `createRootRouteWithContext<{ auth: Auth }>()({ … })`, was no
   declaration at all, every route under it had a parent the file never
   declared, and the file gave no route and no navigation. TanStack's
   kitchen-sink example is written the second way: 0 routes, where it has 11.
   Nothing failed, because "left unresolved rather than guessed" is also what
   a parent in another file looks like. So for a router whose routes hang off
   one another, **count the routes on a real example against its source**
   (`grep -c 'createRoute('`, less the layouts and pathless ones) before
   calling it validated: an edge count of zero is not a precision result. A
   root is the root whatever it is given, so it is read in each form it is
   written; a route other than the root still needs its options written out,
   since they are where its path is.
25. **A router is one by what the file makes it, not by what it is called.**
   Express's reader took a route only from a receiver named `app` or `router`,
   so `const routes = Router()` and `export const usersRouter = express.Router()`
   gave no route: one real backend of 118 route files had routes from 1
   (#3473). And a registration on a router named like a client
   (`api.get('/users', listUsers)` inside a function) was read by the
   cross-tier pass as a request to `GET /users`. A receiver is now also any
   name the file shows to be an app or a router (`routeReceivers` in
   `frameworks/express.ts`): bound to `express()`, `Router()` or any
   `x.Router()`, under the names the file imports them as and as TypeScript and
   Babel compile them, or written with the type `Router`, `IRouter`, `Express`
   or `Application` (a variable, a field, a parameter, a JSDoc `@param`). The
   evidence must be in the file, because the same call on anything else is a
   request or a lookup: firebase-tools has `apiClient.post('/v1/…', …)`,
   `client.get('/o/oauth2/revoke', …)` and `config.get('extensions', {})`
   beside its routers, and none may become a route. Validated on Express's own repository (51 more
   routes, on `blog`, `app1`, `sub`, `apiv1` and others), firebase-tools (17),
   the MCP SDK (2) and a private backend (24): every added route read, none
   wrong, none lost, and nothing changed in four projects with no other
   receiver to find. Not read yet: a router made in another file and imported
   under another name, the value of a wrapper (`addAsync(express())`) or of a
   chain (`Router().use(auth)`), and the other frameworks this reader sees by
   the two names only (`new Hono()`, `fastify()`, h3's `createRouter()`).

---

## The bar for calling one done

Per `CLAUDE.md`'s validation methodology, and what was actually done for the
four routers added on 2026-08-29:

1. **A real repo, not only a fixture.** Every defect in this session's work was
   caught by a real repository and none by the fixture written first.
2. **Recall against ground truth.** `grep` every navigation site in the source
   and account for each one: resolved, or correctly unresolved because it is
   computed.
3. **Precision, site by site.** For every synthesized edge, read the line its
   `registeredAt` names and confirm the tag or call there names that
   destination. Target: zero false positives.
4. **Controls re-indexed.** Node, edge, route and `navigates` counts on repos
   the change should not touch — a change to shared machinery is not done until
   they are byte-identical or the difference is explained.
5. **Full suite green**, and a CHANGELOG entry in the user-facing voice.

---

## Checking this file is still true

```bash
# Which frameworks emit navigates edges
grep -rn "edgeKind: 'navigates'\|kind: 'navigates'" src --include="*.ts" | sed 's|:.*||' | sort -u

# Which languages have branch-guard rules
sed -n "/^const RULES_BY_LANGUAGE/,/^\]);/p" src/graph/branch-guards.ts

# Whether a repo's Screens tab is on, and how many transitions it has
scripts/try-repo.sh <preset>        # prints the navigation count and says which tab is on
```

```sql
-- In a repo's .codegraph/codegraph.db
select count(*) from edges where kind='navigates';
select name, file_path from nodes where kind='route' order by name;   -- duplicates = a layout drawn as a screen
```
