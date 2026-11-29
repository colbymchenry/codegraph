/**
 * A request is matched to a route by what the route spells, not by its shape.
 *
 * The cross-tier pass links a client's request to the one route that serves
 * it. A route made only of wildcards and parameters (`/**`, `/*splat`,
 * `/[...slug]`, `/:bucket/:object`, Laravel's `/{any}`) has the shape of every
 * request of its length: a fallback page, a proxy, a 404, a file server. So
 * each request that reached no other route landed on it, whoever it was meant
 * for. firebase-tools' clients of Google's APIs all "called" its storage
 * emulator's `ALL /**` (66 edges) and `GET /:bucketId/:objectId` (2 more),
 * and such a route also tied with the one that did spell the request's
 * prefix, which then linked nothing.
 *
 * A route now matches a request only when a segment the route spells is one
 * the request spells too. With a literal before the wildcard (`/api/*`,
 * `/files/*path`) a route still serves every request under that prefix, a
 * more specific route still wins over it, and `/` is spelled by both sides.
 * The rule is in the matcher every framework's routes go through, for a
 * client's request and for a test's.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const PACKAGE = JSON.stringify({ name: 'app', dependencies: { express: '^4.19.0', axios: '^1.0.0' } });

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-tier-wildcard-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

/** The routes the requests of the function or method `name` reach, by the pass that links them. */
function reached(cg: CodeGraph, name: string, pass: 'http-client' | 'test-request' = 'http-client'): string[] {
  const from = [...cg.getNodesByKind('function'), ...cg.getNodesByKind('method')].filter((n) => n.name === name);
  expect(from.map((n) => n.name), name).toHaveLength(1);
  return cg
    .getOutgoingEdges(from[0]!.id)
    .filter((e) => (e.metadata as Record<string, unknown> | undefined)?.synthesizedBy === pass)
    .map((e) => cg.getNode(e.target)!.name)
    .sort();
}

describe.each(['default', 'wasm'])('a request beside wildcard routes (%s)', (backend) => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = project({
      'package.json': PACKAGE,
      'src/server.js': `const express = require('express')
const app = express()
function home (req, res) { res.send('home') }
function getUser (req, res) { res.json({}) }
function proxyApi (req, res) { res.end() }
function sendFile (req, res) { res.end() }
function download (req, res) { res.end() }
function fallback (req, res) { res.sendStatus(404) }
function anyPost (req, res) { res.sendStatus(404) }
function anyPut (req, res) { res.sendStatus(404) }
function anyPatch (req, res) { res.sendStatus(404) }
function anyDelete (req, res) { res.sendStatus(404) }
app.get('/', home)
app.get('/api/users/:id', getUser)
app.all('/api/*', proxyApi)
app.get('/files/*path', sendFile)
app.get('/:bucket/:object', download)
app.get('/**', fallback)
app.post('/*', anyPost)
app.put('/*splat', anyPut)
app.patch('/{*splat}', anyPatch)
app.delete('/:rest*', anyDelete)
module.exports = app
`,
      'src/client.js': `const axios = require('axios')
// Requests to someone else's API: no route here spells any of them.
async function loadAccounts (project) { return axios.get(\`/v1/projects/\${project}/accounts\`) }
async function createAccount (body) { return axios.post('/v1/accounts', body) }
async function replaceAccount (body) { return axios.put('/v1/accounts/7', body) }
async function patchAccount (body) { return axios.patch('/v1/accounts/7', body) }
async function removeAccount () { return axios.delete('/v1/accounts/7') }
async function loadRole (role) { return axios.get(\`/roles/\${role}\`) }
async function listTags (registry) { return fetch(\`\${registry}/tags/list\`) }
async function loadPage () { return fetch('/about') }
// Requests this server spells.
async function loadHome () { return fetch('/') }
async function loadUser (id) { return fetch(\`/api/users/\${id}\`) }
async function loadUserThroughBase (api, id) { return fetch(\`\${api}/api/users/\${id}\`) }
async function loadReport () { return fetch('/api/reports/2024/q1') }
async function createUser (body) { return axios.post('/api/users', body) }
async function loadFile () { return fetch('/files/docs/readme.md') }
// Two segments under the prefix, the shape of \`/:bucket/:object\` too.
async function loadReports () { return fetch('/api/reports') }
async function loadKind (kind) { return fetch(\`/api/\${kind}\`) }
module.exports = { loadAccounts, createAccount, replaceAccount, patchAccount, removeAccount, loadRole, listTags, loadPage, loadHome, loadUser, loadUserThroughBase, loadReport, createUser, loadFile, loadReports, loadKind }
`,
    });
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  it('reads every route, wildcards included', () => {
    expect(cg!.getNodesByKind('route').map((r) => r.name).sort()).toEqual([
      'ALL /api/*', 'DELETE /:rest*', 'GET /', 'GET /**', 'GET /:bucket/:object', 'GET /api/users/:id',
      'GET /files/*path', 'PATCH /{*splat}', 'POST /*', 'PUT /*splat',
    ]);
  });

  it('links no request to a route that is only a wildcard, however it is written', () => {
    expect(reached(cg!, 'loadAccounts')).toEqual([]); // was GET /**
    expect(reached(cg!, 'loadPage')).toEqual([]); // was GET /**
    expect(reached(cg!, 'createAccount')).toEqual([]); // was POST /*
    expect(reached(cg!, 'replaceAccount')).toEqual([]); // was PUT /*splat
    expect(reached(cg!, 'patchAccount')).toEqual([]); // was PATCH /{*splat}
    expect(reached(cg!, 'removeAccount')).toEqual([]); // was DELETE /:rest*
  });

  it('nor to a route that is only parameters', () => {
    expect(reached(cg!, 'loadRole')).toEqual([]); // was GET /:bucket/:object
    // Behind a base URL the route is matched by its tail, which spells nothing either.
    expect(reached(cg!, 'listTags')).toEqual([]); // was GET /:bucket/:object
  });

  it('still links a request to the route that spells it, the specific one before the wildcard', () => {
    expect(reached(cg!, 'loadHome')).toEqual(['GET /']);
    expect(reached(cg!, 'loadUser')).toEqual(['GET /api/users/:id']);
    expect(reached(cg!, 'loadUserThroughBase')).toEqual(['GET /api/users/:id']);
  });

  it('still links a request under a prefix to the wildcard that spells the prefix', () => {
    expect(reached(cg!, 'loadReport')).toEqual(['ALL /api/*']);
    expect(reached(cg!, 'createUser')).toEqual(['ALL /api/*']);
    expect(reached(cg!, 'loadFile')).toEqual(['GET /files/*path']);
  });

  it('and no longer loses that link to a tie with a route of the same shape', () => {
    // `GET /:bucket/:object` scored what `ALL /api/*` did, and a tie links nothing.
    expect(reached(cg!, 'loadReports')).toEqual(['ALL /api/*']);
    expect(reached(cg!, 'loadKind')).toEqual(['ALL /api/*']);
  });
});

describe('one route and one request', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  /** The routes a request reaches in a project whose server has the one route `route`. */
  async function served(route: string, request: string): Promise<string[]> {
    const root = project({
      'package.json': PACKAGE,
      'src/server.js': `const app = require('express')()\nfunction handle (req, res) { res.end() }\napp.${route.replace(' ', "('")}', handle)\n`,
      'src/client.js': `const axios = require('axios')\nasync function request (id, body) { return ${request} }\nmodule.exports = { request }\n`,
    });
    roots.push(root);
    const cg = await CodeGraph.init(root, { index: true });
    try {
      expect(cg.getNodesByKind('route')).toHaveLength(1);
      return reached(cg, 'request');
    } finally {
      cg.close();
    }
  }

  // Each wildcard as the frameworks the matcher reads write it: Express 4 and
  // 5, Spring and Ant paths, Rails, Gin and Axum, Next and SvelteKit, ASP.NET.
  it.each([
    ['get /**', "axios.get('/v1/accounts')"],
    ['get /*', "axios.get('/accounts')"],
    ['all /*', "axios.post('/v1/accounts', body)"],
    ['get /*splat', "axios.get('/v1/accounts')"],
    ['get /*filepath', "fetch('/v1/accounts')"],
    ['get /{*splat}', "axios.get('/v1/accounts')"],
    ['get /{**rest}', "axios.get('/v1/accounts')"],
    ['get /:rest*', "axios.get('/v1/accounts')"],
    ['get /[...slug]', "axios.get('/v1/accounts')"],
    ['get /:id', "axios.get('/accounts')"],
    ['get /{any}', "axios.get('/login')"],
    ['get /[page]', "fetch('/about')"],
    ['get /<name>', "fetch('/about')"],
    ['get /:tenant/:id', "axios.get(`/accounts/${id}`)"],
    ['get /:tenant/*', "axios.get('/acme/accounts/7')"],
    ['get /{tenant}/{*rest}', "axios.get('/acme/accounts/7')"],
  ])('a route that spells nothing, %s, serves no request (%s)', async (route, request) => {
    expect(await served(route, request)).toEqual([]);
  });

  it.each([
    ['get /api/*', "axios.get('/api/accounts')", 'GET /api/*'],
    ['get /api/**', "axios.get('/api/accounts/7')", 'GET /api/**'],
    ['all /api/*', "axios.post('/api/accounts', body)", 'ALL /api/*'],
    ['get /static/*filepath', "fetch('/static/css/site.css')", 'GET /static/*filepath'],
    ['get /docs/{*rest}', "fetch('/docs/guide/intro')", 'GET /docs/{*rest}'],
    ['get /files/:path*', "fetch('/files/a/b.txt')", 'GET /files/:path*'],
    ['get /api/[...slug]', "fetch('/api/accounts/7')", 'GET /api/[...slug]'],
    ['get /api/*', "axios.get(`/api/${id}`)", 'GET /api/*'],
    ['get /accounts/:id', "axios.get(`/accounts/${id}`)", 'GET /accounts/:id'],
    ['get /accounts/:id', "axios.get('/accounts/7')", 'GET /accounts/:id'],
    ['get /:lang/docs', "fetch('/en/docs')", 'GET /:lang/docs'],
    ['get /{tenant}/accounts/{id}', "axios.get(`/acme/accounts/${id}`)", 'GET /{tenant}/accounts/{id}'],
    ['get /', "fetch('/')", 'GET /'],
  ])('a route that spells part of the request, %s, serves it (%s)', async (route, request, name) => {
    expect(await served(route, request)).toEqual([name]);
  });
});

describe("a test's request beside wildcard routes", () => {
  let root = '';
  let cg: CodeGraph | undefined;

  beforeAll(async () => {
    root = project({
      'pom.xml': '<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>',
      'src/main/java/app/web/PageController.java': `package app.web;
import org.springframework.web.bind.annotation.*;
@Controller
class PageController {
    @GetMapping("/owners")
    public String owners() { return "owners/list"; }
    @GetMapping("/{page}")
    public String page(@PathVariable String page) { return page; }
    @GetMapping("/**")
    public String notFound() { return "404"; }
}
`,
      'src/test/java/app/web/PageControllerTests.java': `package app.web;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
class PageControllerTests {
    private MockMvc mockMvc;
    void testOwners() throws Exception {
        mockMvc.perform(get("/owners")).andExpect(status().isOk());
    }
    void testHealth() throws Exception {
        mockMvc.perform(get("/management/health")).andExpect(status().isOk());
    }
    void testLogin() throws Exception {
        mockMvc.perform(get("/login")).andExpect(status().isOk());
    }
}
`,
    });
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('reaches the route that spells it, and no fallback of its own program', () => {
    expect(cg!.getNodesByKind('route').map((r) => r.name).sort()).toEqual(['GET /**', 'GET /owners', 'GET /{page}']);
    expect(reached(cg!, 'testOwners', 'test-request')).toEqual(['GET /owners']);
    expect(reached(cg!, 'testHealth', 'test-request')).toEqual([]); // was GET /**
    expect(reached(cg!, 'testLogin', 'test-request')).toEqual([]); // was GET /{page}
  });
});
