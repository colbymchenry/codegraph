/**
 * An Express router or app is one by what the file makes it, not by its name
 * (#3473).
 *
 * Routes were read only from a receiver named `app` or `router`, so a file
 * that wrote `const routes = Router()` or `const itemRoutes = express.Router()`
 * gave no route at all: on a backend of 118 route files, one produced routes.
 * A route registered on a receiver named like an HTTP client (`api`, `server`)
 * was then read by the cross-tier pass as a request to that path.
 *
 * A receiver is now also any name the file shows to be a router or an app:
 * bound to `express()`, `Router()` or `express.Router()` (declared, assigned,
 * a class field, a default parameter; under an import alias; as TypeScript
 * compiles it), or typed `Router`, `IRouter`, `Express` or `Application` (a
 * variable, a field, a parameter, a JSDoc `@param` or `@type`). `app` and
 * `router` stay receivers by name. Any other receiver is still no route:
 * `client.get('/users', config)` is a request, and `cache.delete('/k', x)`
 * is a cache.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { expressResolver } from '../src/resolution/frameworks/express';
import type { Edge } from '../src/types';

/** The routes a file's text registers, by name, in the file's order. */
const routes = (source: string, file = 'routes.ts'): string[] =>
  expressResolver.extract!(file, source).nodes.map((n) => n.name);

/** What each route refers to or calls: "GET /x references:listUsers". */
const handlers = (source: string, file = 'routes.ts'): string[] => {
  const { nodes, references } = expressResolver.extract!(file, source);
  const nameOf = new Map(nodes.map((n) => [n.id, n.name]));
  return references.map((r) => `${nameOf.get(r.fromNodeId)} ${r.referenceKind}:${r.referenceName}`);
};

describe('a router or an app under another name (#3473)', () => {
  it("reads the issue's two files", () => {
    expect(routes(`import { Router } from "express";
const routes = Router();
routes.get("/", OrderController.index);
routes.post("/", OrderController.store);
export default routes;
`)).toEqual(['GET /', 'POST /']);
    expect(routes(`import express from "express";
const itemRoutes = express.Router();
itemRoutes.get("/", ItemController.index);
itemRoutes.post("/", ItemController.store);
export default itemRoutes;
`)).toEqual(['GET /', 'POST /']);
  });

  it('reads an app made by `express()`', () => {
    expect(routes(`const express = require('express');
const api = express();
api.get('/health', health);
api.use('/v1', v1);
`, 'server.js')).toEqual(['GET /health', 'USE /v1']);
  });

  it('reads a declaration with a type, with options, exported, or made with `new`', () => {
    expect(routes(`import express, { Router } from 'express';
const typed: Router = Router();
const qualified: express.Router = express.Router();
const child = Router({ mergeParams: true });
export const usersRouter = Router();
const made = new Router();
const madeQualified = new express.Router({ strict: true });
typed.get('/a', a);
qualified.get('/b', b);
child.get('/:id', c);
usersRouter.get('/d', d);
made.get('/e', e);
madeQualified.get('/f', f);
`)).toEqual(['GET /a', 'GET /b', 'GET /:id', 'GET /d', 'GET /e', 'GET /f']);
  });

  it('reads `var`, `let`, several declared at once, and a name assigned later', () => {
    expect(routes(`var express = require('express');
var admin = express.Router(), reports = express.Router();
let late;
late = express.Router();
admin.get('/a', a);
reports.get('/r', r);
late.get('/l', l);
`, 'routes.js')).toEqual(['GET /a', 'GET /r', 'GET /l']);
  });

  it('follows the names `express` and `Router` are imported under', () => {
    expect(routes(`import { Router as R } from 'express';
const users = R();
users.get('/u', listUsers);
`)).toEqual(['GET /u']);
    expect(routes(`import ex from 'express';
const admin = ex();
const v1 = ex.Router();
admin.get('/a', a);
v1.get('/v', v);
`)).toEqual(['GET /a', 'GET /v']);
    expect(routes(`import * as e from 'express';
const site = e();
site.get('/s', s);
`)).toEqual(['GET /s']);
    expect(routes(`const { Router } = require('express');
const things = Router();
things.get('/t', t);
`, 'things.js')).toEqual(['GET /t']);
    expect(routes(`const { json, Router: MakeRouter } = require('express');
const more = MakeRouter();
more.get('/m', m);
`, 'more.js')).toEqual(['GET /m']);
    expect(routes(`const MakeRouter = require('express').Router;
const other = MakeRouter();
other.get('/o', o);
`, 'other.js')).toEqual(['GET /o']);
  });

  it('reads a router or an app made straight from `require`', () => {
    expect(routes(`const pages = require('express').Router();
const web = require('express')();
pages.get('/p', p);
web.get('/w', w);
`, 'web.js')).toEqual(['GET /p', 'GET /w']);
  });

  it('reads `express-promise-router`, whose export is the router', () => {
    expect(routes(`import PromiseRouter from 'express-promise-router';
const accounts = PromiseRouter();
accounts.get('/accounts', list);
`)).toEqual(['GET /accounts']);
    expect(routes(`const makeRouter = require('express-promise-router');
const orders = makeRouter();
orders.post('/orders', create);
`, 'orders.js')).toEqual(['POST /orders']);
  });

  it('reads a router held on a class', () => {
    expect(routes(`import { Router } from 'express';
export class UserRoutes {
  public readonly routes = Router();
  private api: Router;
  constructor() {
    this.api = Router();
    this.routes.get('/users', this.list);
    this.api.post('/users', this.create);
  }
}
`)).toEqual(['GET /users', 'POST /users']);
    expect(routes(`const express = require('express');
class Server {
  constructor() {
    this.http = express();
    this.http.get('/ping', ping);
  }
}
`, 'server.js')).toEqual(['GET /ping']);
  });

  it('reads a function handed the app or the router, by the type of its parameter', () => {
    expect(routes(`import type { Router } from 'express';
export function register(api: Router) {
  api.get('/a', a);
}
`)).toEqual(['GET /a']);
    expect(routes(`import express from 'express';
export default (web: express.Application) => {
  web.post('/b', b);
};
export const mount = (server: express.Express, sub: express.IRouter): void => {
  server.get('/c', c);
  sub.use('/d', d);
};
`)).toEqual(['POST /b', 'GET /c', 'USE /d']);
    expect(routes(`import { Application, Express, IRouter } from 'express';
function a(one: Application, two?: Express, three: IRouter | undefined = undefined) {
  one.get('/1', h);
  two.get('/2', h);
  three.get('/3', h);
}
`)).toEqual(['GET /1', 'GET /2', 'GET /3']);
  });

  it('reads a variable or a field declared with the type and filled in elsewhere', () => {
    expect(routes(`import { Router } from 'express';
let shared: Router;
export function setRoutes(made: Router) {
  shared = made;
  shared.get('/shared', h);
}
`)).toEqual(['GET /shared']);
  });

  it('reads the type from JSDoc in a JavaScript file', () => {
    expect(routes(`/**
 * @param {import('express').Router} api
 * @param {object} deps
 */
module.exports = (api, deps) => {
  api.get('/j', deps.list);
};
`, 'routes.js')).toEqual(['GET /j']);
    expect(routes(`/** @param {express.Application} [server] the app */
function attach(server) {
  server.post('/k', k);
}
/** @type {import('express').Router} */
const held = make();
held.get('/held', h);
`, 'attach.js')).toEqual(['POST /k', 'GET /held']);
  });

  it('reads the chained `.route()` form on such a receiver', () => {
    expect(routes(`import { Router } from 'express';
const products = Router();
products.route('/:id').get(getProduct).put(protect, updateProduct);
`)).toEqual(['GET /:id', 'PUT /:id']);
  });

  it('reads what TypeScript and Babel compile an import to', () => {
    expect(routes(`"use strict";
const express_1 = require("express");
const storage = (0, express_1.Router)();
storage.get("/b/:bucket", list);
`, 'lib/storage.js')).toEqual(['GET /b/:bucket']);
    expect(routes(`"use strict";
const express_1 = __importDefault(require("express"));
const hub = (0, express_1.default)();
const plain = express_1.default();
hub.get("/hub", a);
plain.get("/plain", b);
`, 'lib/hub.js')).toEqual(['GET /hub', 'GET /plain']);
    expect(routes(`var _express = _interopRequireDefault(require("express"));
var site = (0, _express.default)();
var pages = _express.default.Router();
site.get('/site', a);
pages.get('/pages', b);
`, 'lib/site.js')).toEqual(['GET /site', 'GET /pages']);
  });

  it('reads every name of a chained assignment', () => {
    expect(routes(`var express = require('express');
var admin = module.exports = express.Router();
admin.get('/admin', a);
exports.api = express.Router();
exports.api.get('/api', b);
`, 'admin.js')).toEqual(['GET /admin', 'GET /api']);
  });

  it('binds the handler as it does for `router`', () => {
    const source = `import { Router } from 'express';
const orders = Router();
orders.get('/', auth, OrderController.index);
orders.post('/', async (req, res) => {
  const saved = await saveOrder(req.body);
  res.status(201).json(present(saved));
});
`;
    expect(handlers(source)).toEqual(expect.arrayContaining([
      'GET / references:index',
      'POST / calls:saveOrder',
      'POST / calls:present',
    ]));
    expect(handlers(source).some((h) => h.startsWith('GET / calls:'))).toBe(false);
  });
});

describe('a receiver the file does not show to be a router', () => {
  it('is no route when it is a map, a cache or a set of parameters', () => {
    expect(routes(`const cache = new Map();
const params = new URLSearchParams(location.search);
cache.get('/users', fallback);
cache.delete('/users', now);
params.get('/x', y);
store.all('/k', v);
`)).toEqual([]);
  });

  it('is no route when it is an HTTP client', () => {
    expect(routes(`import axios from 'axios';
const client = axios.create({ baseURL });
const api = makeClient();
export const load = () => client.get('/users', { params });
export const save = (body) => api.post('/users', body);
export const swap = (body) => http.put('/users/1', body);
export class Users {
  constructor(private http: HttpClient, private router: Router) {}
  remove() { return this.http.delete('/api/users/1', options); }
}
`)).toEqual([]);
  });

  it('is no route when it is a test agent', () => {
    expect(routes(`const request = require('supertest');
const agent = request.agent(app);
request(app).get('/x', done);
agent.post('/login', done);
nock.get('/y', reply);
`, 'app.test.js')).toEqual([]);
  });

  it('is no route for a name that only resembles one', () => {
    expect(routes(`import userRoutes from './userRoutes';
const routes = loadRoutes();
const apiRouter = buildRouter();
userRoutes.get('/a', a);
routes.get('/b', b);
apiRouter.get('/c', c);
`)).toEqual([]);
  });

  it('is no route for a type or a factory that only resembles one', () => {
    expect(routes(`const a: RouterOptions = {};
const b: ExpressRequest = req;
const c: ApplicationConfig = cfg;
const d = createRouter();
const e = useRouter();
const f = new VueRouter({ routes: [] });
const g: Map<string, Router> = new Map();
a.get('/a', x);
b.get('/b', x);
c.get('/c', x);
d.get('/d', x);
e.get('/e', x);
f.get('/f', x);
g.get('/g', x);
`)).toEqual([]);
  });

  it('is no route when the router is only compared with, or declared in a comment', () => {
    expect(routes(`import { Router } from 'express';
// const client = Router();
/* let other: Router; */
/** const documented = express(); */
if (kind === Router()) run();
const same = left == express();
const less = count <= express();
client.get('/a', x);
other.get('/b', x);
documented.get('/c', x);
kind.get('/e', x);
left.get('/f', x);
same.get('/g', x);
count.get('/h', x);
less.get('/i', x);
`)).toEqual([]);
  });

  it('is no route for the result of a call on a new router', () => {
    expect(routes(`import express from 'express';
const res = await request(express()).get('/x');
const stack = express.Router().stack;
res.get('/a', x);
stack.get('/b', x);
`)).toEqual([]);
  });

  it('leaves a file that builds an Elysia app to the Elysia reader', () => {
    expect(routes(`import { Elysia } from 'elysia';
import { Router } from 'express';
const legacy = Router();
legacy.get('/legacy', h);
`)).toEqual([]);
  });

  it('keeps `app` and `router` receivers by name, wherever they come from', () => {
    expect(routes(`module.exports = function (app, passport) {
  app.get('/login', show);
  this.router.post('/login', passport.authenticate('local'), done);
  server.app.get('/nested', nested);
  $app.get('/dollar', dollar);
};
`, 'routes.js')).toEqual(['GET /login', 'POST /login', 'GET /nested', 'GET /dollar']);
  });
});

describe('a large file of routers under their own names', () => {
  // Each router is found by the call that makes it, from the characters beside
  // that call. A look through the file, or back to the start of the line, for
  // each of them would cost the square of the file: minutes at this size
  // (docs/design/large-file-performance.md). It takes well under a second.
  const ALLOWED_MS = 20_000;
  const routers = (bytes: number, unit: (i: number) => string, head: string): { text: string; count: number } => {
    const parts = [head];
    let length = head.length;
    let count = 0;
    for (; length < bytes; count++) {
      const part = unit(count);
      parts.push(part);
      length += part.length;
    }
    return { text: parts.join(''), count };
  };
  const timed = (file: string, text: string): { names: string[]; ms: number } => {
    const started = performance.now();
    const names = expressResolver.extract!(file, text).nodes.map((n) => n.name);
    return { names, ms: performance.now() - started };
  };

  it('is read in the time its size asks for when every router is on one line', () => {
    const { text, count } = routers(2.5 * 1024 * 1024,
      (i) => `var r${i}=express.Router();r${i}.get("/m${i}",function(a,b){b.json(helper(${i}))});`,
      "var express=require('express');function helper(x){return x}");
    const { names, ms } = timed('server.js', text);
    expect(ms).toBeLessThan(ALLOWED_MS);
    expect(names).toHaveLength(count);
    expect(names[5]).toBe('GET /m5');
    expect(names[count - 1]).toBe(`GET /m${count - 1}`);
  });

  it('and when each is declared with its type, far from the routes that use it', () => {
    const count = 20_000;
    const declared = Array.from({ length: count }, (_, i) => `export const routes${i}: Router = Router({ mergeParams: true });\n`).join('');
    const used = Array.from({ length: count }, (_, i) => `routes${i}.post('/p${i}', (req, res) => { res.json(save(${i})); });\n`).join('');
    // Requests on a client between them, which stay requests.
    const requests = Array.from({ length: count }, (_, i) => `export const load${i} = () => client.get('/things/${i}', { params });\n`).join('');
    const { names, ms } = timed('routes.ts', `import { Router } from 'express';\n${declared}${requests}${used}`);
    expect(ms).toBeLessThan(ALLOWED_MS);
    expect(names).toHaveLength(count);
    expect(names[0]).toBe('POST /p0');
    expect(names[count - 1]).toBe(`POST /p${count - 1}`);
  });
});

describe.each(['default', 'wasm'])('routes on a router under another name, indexed (%s)', (backend) => {
  let root = '';
  let cg: CodeGraph | undefined;
  let kernel: string | undefined;

  beforeAll(async () => {
    kernel = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-express-router-names-'));
    const files: Record<string, string> = {
      'package.json': '{ "name": "repro", "dependencies": { "express": "^4.18.0", "axios": "^1.0.0" } }\n',
      // The issue's project.
      'src/app.ts': `import express from "express";
import userRoutes from "./routes/userRoutes";
import orderRoutes from "./routes/orderRoutes";
import itemRoutes from "./routes/itemRoutes";
import { mountReports } from "./routes/reports";

const app = express();
app.use("/users", userRoutes);
app.use("/orders", orderRoutes);
app.use("/items", itemRoutes);
mountReports(app);
export default app;
`,
      'src/controllers.ts': `export const UserController = { index() {}, store() {} };
export const OrderController = { index() {}, store() {} };
export const ItemController = { index() {}, store() {} };
export function listRecentOrders(req: unknown, res: unknown) {}
export function importItems(req: unknown, res: unknown) {}
`,
      'src/routes/userRoutes.ts': `import { Router } from "express";
import { UserController } from "../controllers";
const router = Router();
router.get("/", UserController.index);
router.post("/", UserController.store);
export default router;
`,
      'src/routes/orderRoutes.ts': `import { Router } from "express";
import { OrderController, listRecentOrders } from "../controllers";
const routes = Router();
routes.get("/", OrderController.index);
routes.post("/", OrderController.store);
routes.get("/recent", listRecentOrders);
export default routes;
`,
      'src/routes/itemRoutes.ts': `import express from "express";
import { ItemController, importItems } from "../controllers";
const itemRoutes = express.Router();
itemRoutes.get("/", ItemController.index);
itemRoutes.post("/", ItemController.store);
itemRoutes.post("/import", authorize, importItems);
export default itemRoutes;
`,
      // A router named like an HTTP client, registered inside a function.
      'src/routes/reports.ts': `import express, { Router } from "express";

export function listInternalUsers(req: express.Request, res: express.Response) {
  res.json([]);
}

export function mountReports(server: express.Express) {
  const api = Router();
  api.get("/users", listInternalUsers);
  server.use("/internal", api);
}
`,
      // A real client beside them.
      'src/client.ts': `import axios from "axios";
const client = axios.create({ timeout: 1000 });
export async function loadOrders() {
  return client.get("/orders", { params: { page: 1 } });
}
`,
    };
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    }
    cg = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (kernel === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernel;
  });

  /** The routes of a file: "GET /orders". */
  const routesIn = (file: string): string[] =>
    cg!.getNodesByKind('route').filter((r) => r.filePath === file).map((r) => r.name).sort();

  /** What a route refers to, by qualified name. */
  const refersTo = (file: string, name: string): string[] => {
    const route = cg!.getNodesByKind('route').find((r) => r.filePath === file && r.name === name);
    expect(route, `${file} ${name}`).toBeDefined();
    return cg!
      .getOutgoingEdges(route!.id)
      .filter((e) => e.kind === 'references')
      .map((e) => cg!.getNode(e.target)!.qualifiedName)
      .sort();
  };

  /** The routes a function's HTTP requests reach. */
  const requests = (fn: string): string[] => {
    const from = cg!.getNodesByKind('function').find((n) => n.name === fn);
    expect(from, fn).toBeDefined();
    return cg!
      .getOutgoingEdges(from!.id)
      .filter((e: Edge) => (e.metadata as Record<string, unknown> | undefined)?.synthesizedBy === 'http-client')
      .map((e) => cg!.getNode(e.target)!.name)
      .sort();
  };

  it("finds the routes of every router in the issue's project, under its mount", () => {
    expect(routesIn('src/routes/userRoutes.ts')).toEqual(['GET /users', 'POST /users']);
    expect(routesIn('src/routes/orderRoutes.ts')).toEqual(['GET /orders', 'GET /orders/recent', 'POST /orders']);
    expect(routesIn('src/routes/itemRoutes.ts')).toEqual(['GET /items', 'POST /items', 'POST /items/import']);
  });

  it('links each route to its handler', () => {
    expect(refersTo('src/routes/orderRoutes.ts', 'GET /orders/recent')).toEqual(['listRecentOrders']);
    expect(refersTo('src/routes/itemRoutes.ts', 'POST /items/import')).toEqual(['importItems']);
  });

  it('reads a registration on a router named like a client as a route, not as a request', () => {
    // On main `api.get("/users", …)` was a request from `mountReports` to the
    // `GET /users` of userRoutes.ts.
    expect(routesIn('src/routes/reports.ts')).toEqual(['GET /users', 'USE /internal']);
    expect(refersTo('src/routes/reports.ts', 'GET /users')).toEqual(['listInternalUsers']);
    expect(requests('mountReports')).toEqual([]);
  });

  it('still links a real client to the route it requests', () => {
    expect(requests('loadOrders')).toEqual(['GET /orders']);
  });
});
