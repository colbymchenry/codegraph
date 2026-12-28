/**
 * A Python base is what the file binds its name to (#3917): `class User(Base)`
 * after `Base = declarative_base()`, or in `def build(Base):`, extends no class
 * of another file that happens to be named `Base`. What the name is given isn't
 * read: a file whose imports lead to that class's module keeps the link, and so
 * does one that doesn't bind the name.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const LINKED = 'lib/storage.py:Base';

/** What the file holds before `class Sub(Base)`, or all of it, and whether `Sub` extends lib/storage.py's `Base`. */
const REBOUND: Record<string, string> = {
  call: 'from orm import declarative_base\n\nBase = declarative_base()\n\nclass Sub(Base):\n    pass\n',
  other_class: 'class Row:\n    pass\n\nBase = Row\n\nclass Sub(Base):\n    pass\n',
  parameter: 'def build(Base):\n    class Sub(Base):\n        pass\n    return Sub\n',
  wrapped_parameter: 'def build(\n    name,\n    Base=None,\n):\n    class Sub(Base):\n        pass\n    return Sub\n',
  local: 'def build(make):\n    Base = make()\n    class Sub(Base):\n        pass\n    return Sub\n',
  closure: 'def build(make):\n    Base = make()\n    def inner():\n        class Sub(Base):\n            pass\n        return Sub\n    return inner\n',
  method_local: 'class T:\n    def test(self):\n        Base = self.make()\n        class Sub(Base):\n            pass\n',
  in_a_string: 'Base = make(name="Base")\n\nclass Sub(Base):\n    pass\n',
  subscripted: 'Base = make()\n\nclass Sub(Base[int]):\n    pass\n',
  tuple: 'engine, (Base, x) = setup()\n\nclass Sub(Base):\n    pass\n',
  annotated: 'Base: type = make()\n\nclass Sub(Base):\n    pass\n',
  with_target: 'with registry() as Base:\n    class Sub(Base):\n        pass\n',
  loop_target: 'for Base in bases():\n    class Sub(Base):\n        pass\n',
  walrus: 'if (Base := make()):\n    class Sub(Base):\n        pass\n',
  one_line_if: 'if x: Base = make()\nelse: Base = other()\n\nclass Sub(Base):\n    pass\n',
  after_star: 'from sqlalchemy import *\n\nBase = declarative_base()\n\nclass Sub(Base):\n    pass\n',
  main_block: 'if __name__ == "__main__":\n    Base = make()\n    class Sub(Base):\n        pass\n',
  class_body: 'class Outer:\n    Base = make()\n    class Sub(Base):\n        pass\n',
  global_name: 'def setup():\n    global Base\n    Base = make()\n\ndef build():\n    class Sub(Base):\n        pass\n',
  nonlocal_name: 'def build(make):\n    def fill():\n        nonlocal Base\n        Base = make()\n    def use():\n        class Sub(Base):\n            pass\n    return fill, use\n',
  after_text: 'def build(make):\n    Base = make()\n    sql = """\nselect Base\nfrom t\n"""\n    class Sub(Base):\n        pass\n',
  text_closed_at_the_margin: 'class T:\n    def test(self):\n        Base = self.make()\n        sql = """\nselect\n""".strip()\n        class Sub(Base):\n            pass\n',
  attribute_of_self: 'class T:\n    def test(self):\n        Base = self.classes.Base\n        class Sub(Base):\n            pass\n',
  helper_from_outside: 'from django.db import models\n\ndef pick():\n    return models.Base\n\nBase = pick()\n\nclass Sub(Base):\n    pass\n',
  registered: 'registry["Base"] = Base = make()\n\nclass Sub(Base):\n    pass\n',
  words_of_its_path: 'import lib\n\nKIND = "lib"\nBase = make(name="Base")\n\nclass Sub(Base):\n    pass\n',
  star_of_another_module: 'from lib.other import *\n\nBase = make()\n\nclass Sub(Base):\n    pass\n',
  second_variable: '_made = make()\nBase = _made\n\nclass Sub(Base):\n    pass\n',
  round_and_round: 'Other = make()\nBase = Other\nOther = Base\n\nclass Sub(Base):\n    pass\n',
  wrapped_after: 'Base = make()\nBase = patched(Base)\n\nclass Sub(Base):\n    pass\n',
  labelled: 'Base = make("lib.models", name="Base")\n\nclass Sub(Base):\n    pass\n',
  outside_attribute: 'from django.db import models\n\nBase = models.Base\n\nclass Sub(Base):\n    pass\n',
  decorated: 'Base = make()\n\n@register\n@other(1)\nclass Sub(Base):\n    pass\n',
  crlf: 'Base = make()\r\n\r\nclass Sub(Base):\r\n    pass\r\n',
};

/** Something else too, but in a file that imports the class's module: the link stays, as it was before the check. */
const LEFT: Record<string, string> = {
  an_instance: 'import lib.storage\n\nBase = make(lib.storage.Base())\n\nclass Sub(Base):\n    pass\n',
  other_function_imports: 'def one():\n    from lib.storage import Base\n    return Base\n\ndef two(make):\n    Base = make()\n    class Sub(Base):\n        pass\n',
  star_hidden_by_a_parameter: 'from lib.storage import *\n\ndef build(Base):\n    class Sub(Base):\n        pass\n',
  star_replaced: 'from lib.storage import *\n\nBase = make()\n\nclass Sub(Base):\n    pass\n',
  imports_the_module: 'from lib.storage import Row\n\nBase = make(Row)\n\nclass Sub(Base):\n    pass\n',
};

const KEPT: Record<string, string> = {
  helper_with_an_alias: 'def pick():\n    from lib.storage import Base as B\n    return B\n\nBase = pick()\n\nclass Sub(Base):\n    pass\n',
  one_line_helper: 'def pick(): from lib.storage import Base; return Base\n\nBase = pick()\n\nclass Sub(Base):\n    pass\n',
  helper_module: 'from lib.api import pick\n\nBase = pick()\n\nclass Sub(Base):\n    pass\n',
  annotated_only: 'from lib import storage\n\nBase: type[storage.Base] = load()\n\nclass Sub(Base):\n    pass\n',
  from_a_table: 'from lib import storage\n\nBASES = {1: storage.Base}\nBase = BASES[kind]\n\nclass Sub(Base):\n    pass\n',
  version_check: 'import sys\n\nif sys.version_info[:2] >= (3, 8): from lib.storage import Base\nelse: Base = object\n\nclass Sub(Base):\n    pass\n',
  default_by_string: 'def build(Base=import_string("lib.storage.Base")):\n    class Sub(Base):\n        pass\n',
  by_relative_string: 'Base = lazy_import(".storage", "Base")\n\nclass Sub(Base):\n    pass\n',
  imported: 'from lib.storage import Base\n\nclass Sub(Base):\n    pass\n',
  attribute: 'import lib.storage as storage\n\nBase = storage.Base\n\nclass Sub(Base):\n    pass\n',
  chained: 'from lib import storage\n\n_B = Base = storage.Base\n\nclass Sub(Base):\n    pass\n',
  tuple: 'from lib import storage\n\nRow, Base = storage.Row, storage.Base\n\nclass Sub(Base):\n    pass\n',
  wrapped: 'from lib import storage\n\nBase = (\n    storage.Base\n)\n\nclass Sub(Base):\n    pass\n',
  annotated: 'from lib import storage\n\nBase: type[object] = storage.Base\n\nclass Sub(Base):\n    pass\n',
  either: 'from lib import storage\n\nBase = make() if x else storage.Base\n\nclass Sub(Base):\n    pass\n',
  two_branches: 'from lib import storage\n\nif x:\n    Base = make()\nelse:\n    Base = storage.Base\n\nclass Sub(Base):\n    pass\n',
  imported_module: 'import importlib\n\nBase = importlib.import_module("lib.storage").Base\n\nclass Sub(Base):\n    pass\n',
  local_of_an_import: 'from lib.storage import Base\n\nclass T:\n    def fixture(self):\n        Base = super().fixture()\n        class Sub(Base):\n            pass\n',
  default: 'from lib import storage\n\ndef build(Base=storage.Base):\n    class Sub(Base):\n        pass\n',
  alias: 'from lib.storage import Base as _Base\n\nBase = _Base\n\nclass Sub(Base):\n    pass\n',
  by_string: 'Base = import_string("lib.storage.Base")\n\nclass Sub(Base):\n    pass\n',
  get_attribute: 'from lib import storage\n\nBase = getattr(storage, "Base")\n\nclass Sub(Base):\n    pass\n',
  fallback: 'try:\n    from lib.storage import Base\nexcept ImportError:\n    Base = object\n\nclass Sub(Base):\n    pass\n',
  one_line_try: 'try: from lib.storage import Base\nexcept ImportError: Base = object\n\nclass Sub(Base):\n    pass\n',
  star: 'from lib.storage import *\n\nclass Sub(Base):\n    pass\n',
  unbound: 'class Sub(Base):\n    pass\n',
  bound_later: 'from lib.storage import *\n\nclass Sub(Base):\n    pass\n\nBase = None\n',
  comprehension: 'from lib import storage\n\nBase = storage.Base\n\ndef build(xs):\n    names = [Base for Base in xs]\n    class Sub(Base):\n        pass\n',
  lambda_parameter: 'from lib.storage import *\n\nf = lambda Base: Base\n\nclass Sub(Base):\n    pass\n',
  keyword: 'from lib.storage import *\n\nmake(Base=1)\nd = dict(\n    Base=2,\n)\n\nclass Sub(Base):\n    pass\n',
  stored_into: 'from lib.storage import *\n\nBase.name = 1\nregistry[Base] = 2\n\nclass Sub(Base):\n    pass\n',
  outer_class_body: 'from lib.storage import *\n\nclass Outer:\n    Base = make()\n    def build(self):\n        class Sub(Base):\n            pass\n',
  class_body: 'from lib import storage\n\nBase = make()\n\nclass Outer:\n    Base = storage.Base\n    class Sub(Base):\n        pass\n',
  docstring: '"""\nBase = make()\n"""\nfrom lib.storage import *\n\nclass Sub(Base):\n    pass\n',
  helper_method: 'class T:\n    def _base(self):\n        from lib.storage import Base\n        return Base\n    def test(self):\n        Base = self._base()\n        class Sub(Base):\n            pass\n',
  inherited_helper: 'class One:\n    def _target(self):\n        from lib.storage import Base\n        return Base\n\nclass Two(One):\n    def _target(self):\n        Base = super()._target()\n        class Sub(Base):\n            pass\n        return Sub\n',
  helper_attribute: 'from lib import storage\n\ndef pick():\n    return storage.Base\n\nBase = pick()\n\nclass Sub(Base):\n    pass\n',
  declared_type: 'from lib.storage import base_type\n\nBase = base_type()\n\nclass Sub(Base):\n    pass\n',
  star_fallback: 'try:\n    from lib.storage import *\nexcept ImportError:\n    Base = object\n\nclass Sub(Base):\n    pass\n',
  star_passed_on: 'from lib.api import *\n\nif DEBUG:\n    Base = make()\n\nclass Sub(Base):\n    pass\n',
  from_itself: 'from lib import storage\n\nBase = storage.Base\nBase = patched(Base)\n\nclass Sub(Base):\n    pass\n',
  default_of_itself: 'from lib import storage\n\nBase = storage.Base\n\ndef build(Base=Base):\n    class Sub(Base):\n        pass\n',
  second_variable: 'from lib import storage\n\n_default = storage.Base\nBase = _default\n\nclass Sub(Base):\n    pass\n',
  by_dotted_string: 'Base = load_class("lib.storage.Base")\n\nclass Sub(Base):\n    pass\n',
  by_two_strings: 'Base, found = optional_import("lib.storage", name="Base")\n\nclass Sub(Base):\n    pass\n',
  by_subscript: 'import lib.storage\n\nBase = vars(lib.storage)["Base"]\n\nclass Sub(Base):\n    pass\n',
  one_line_if: 'if PY3: from lib.storage import Base\nelse: Base = object\n\nclass Sub(Base):\n    pass\n',
  one_line_except: 'try:\n    Base = make()\nexcept ImportError: from lib.storage import Base\n\nclass Sub(Base):\n    pass\n',
  own_attribute: 'from lib import storage\n\nclass T:\n    target = storage.Base\n    def test(self):\n        Base = self.target\n        class Sub(Base):\n            pass\n',
  helper_with_a_local: 'def pick():\n    import lib.storage as s\n    B = s.Base\n    return B\n\nBase = pick()\n\nclass Sub(Base):\n    pass\n',
  parent_package: 'import deep.other\n\nBase = deep.Base\n\nclass Sub(Base):\n    pass\n',
  through_packages: 'import nn\n\nBase = nn.Base\n\nclass Sub(Base):\n    pass\n',
  lazy_package: 'import lazy\n\nBase = lazy.Base\n\nclass Sub(Base):\n    pass\n',
  script_import: 'import sys\n\nsys.path.insert(0, "lib")\nimport storage\n\nBase = storage.Base\n\nclass Sub(Base):\n    pass\n',
  missing_module: 'from lib.soon import pick\n\nBase = pick()\n\nclass Sub(Base):\n    pass\n',
  by_package_string: 'Base = import_string("lib.Base")\n\nclass Sub(Base):\n    pass\n',
  by_path: 'mod = load_file("storage", "./lib/storage.py")\nBase = mod.Base\n\nclass Sub(Base):\n    pass\n',
  by_parent_string: 'Base = import_module("..storage", __package__).Base\n\nclass Sub(Base):\n    pass\n',
  text_closed_at_the_margin: 'from lib.storage import *\n\nclass T:\n    Base = make()\n    def test(self):\n        sql = """\nselect\n""".strip()\n        class Sub(Base):\n            pass\n',
  qualified: 'import lib.storage\n\nBase = make()\n\nclass Sub(lib.storage.Base):\n    pass\n',
};

const FILES: Record<string, string> = {
  'lib/__init__.py': '',
  'lib/storage.py': 'class Row:\n    pass\n\n\nclass Base:\n    @classmethod\n    def make(cls):\n        return cls()\n\n\ndef base_type() -> "type[Base]":\n    return build()\n',
  'lib/api.py': 'from .storage import Base, Row\n',
  'lib/other.py': 'class Other:\n    @classmethod\n    def make(cls):\n        return cls()\n',
  'nn/__init__.py': 'from .modules import *\n',
  'nn/modules/__init__.py': 'from .module import Base\n',
  'nn/modules/module.py': 'from lib.storage import Base\n',
  'deep/__init__.py': 'from lib.storage import Base\n',
  'deep/other.py': 'X = 1\n',
  'lazy/__init__.py': '_LAZY = {"Base": "lib.storage"}\n\n\ndef __getattr__(name):\n    return getattr(import_module(_LAZY[name]), name)\n',
  'fixtures/conftest.py': 'import pytest\nfrom lib.storage import Base as _Base\n\n\n@pytest.fixture\ndef Base():\n    return _Base\n',
  'fixtures/unit/test_sub.py': 'import pytest\n\n\ndef test_sub(Base):\n    class Sub(Base):\n        pass\n',
  'accounts/second.py': 'from django.contrib.auth import get_user_model\n\nUserModel = get_user_model()\nUser = UserModel\n\n\nclass Second(User):\n    pass\n',
  'accounts/proxy.py': 'User = apps.get_model("accounts", "User")\n\n\nclass Proxy(User):\n    pass\n',
  'accounts/models.py': 'class User:\n    pass\n',
  'accounts/staff.py': 'from django.contrib.auth import get_user_model\n\nUser = get_user_model()\n\n\nclass Staff(User):\n    pass\n',
  'app/rebound.py': 'from orm import declarative_base\n\nBase = declarative_base()\n\n\nclass Rebound(Base):\n    pass\n\n\ndef through_a_rebound():\n    Rebound.make()\n',
  'app/calls.py': 'from orm import declarative_base\nfrom lib import storage\n\nBase = declarative_base()\n\n\nclass Mine(storage.Base):\n    pass\n\n\ndef through_the_project():\n    Mine.make()\n\n\nclass Both(Mixin[Base], storage.Base):\n    pass\n\n\ndef through_both():\n    Both.make()\n',
};
for (const [name, text] of Object.entries(REBOUND)) FILES[`rebound/${name}.py`] = text;
for (const [name, text] of Object.entries(LEFT)) FILES[`left/${name}.py`] = text;
for (const [name, text] of Object.entries(KEPT)) FILES[`kept/${name}.py`] = text;

let root = '';
let cg: CodeGraph;

const write = (rel: string, content: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-rebound-bases-'));
  for (const [rel, content] of Object.entries(FILES)) write(rel, content);
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const bases = (file: string, name: string): string[] => {
  const node = cg.getNodesInFile(file).find((n) => n.name === name && n.kind === 'class')!;
  expect(node, `${file} ${name}`).toBeDefined();
  return cg.getOutgoingEdges(node.id).filter((e) => e.kind === 'extends').map((e) => {
    const target = cg.getNode(e.target)!;
    return `${target.filePath}:${target.name}`;
  });
};

const calls = (file: string, fn: string): string[] => {
  const node = cg.getNodesInFile(file).find((n) => n.name === fn && n.kind === 'function')!;
  return cg.getOutgoingEdges(node.id).filter((e) => e.kind === 'calls')
    .map((e) => cg.getNode(e.target)!).filter((n) => n.kind === 'method').map((n) => n.qualifiedName);
};

/** Classes a file gets while it runs, or through an import that can't be followed: a project each, the class in the first file. */
const LOOKED_UP: Record<string, Record<string, string>> = {
  'a path kept in another module': {
    'lib/storage.py': 'class Base:\n    pass\n',
    'app/conf.py': 'BASE_CLASS = "lib.storage.Base"\n',
    'app/sub.py': 'from app import conf\nfrom tools import import_string\n\nBase = import_string(conf.BASE_CLASS)\n\n\nclass Sub(Base):\n    pass\n',
  },
  'a package that loads its modules when asked': {
    'lib/storage.py': 'class Base:\n    pass\n',
    'lib/__init__.py': 'import importlib\n\n_submodules = ["storage"]\n\n\ndef __getattr__(name):\n    return importlib.import_module(f"lib.{name}")\n',
    'app/sub.py': 'import lib\n\nBase = lib.storage.Base\n\n\nclass Sub(Base):\n    pass\n',
  },
  'a helper beside the file, imported as a script would': {
    'lib/storage.py': 'class Base:\n    pass\n',
    'app/__init__.py': '',
    'app/helper.py': 'from lib.storage import Base as _Base\n\n\ndef get_base():\n    return _Base\n',
    'app/sub.py': 'import helper\n\nBase = helper.get_base()\n\n\nclass Sub(Base):\n    pass\n',
  },
  'a helper that imports past its package': {
    'top/lib/storage.py': 'class Base:\n    pass\n',
    'top/app/__init__.py': '',
    'top/app/helper.py': 'from ..lib.storage import Base as _Base\n\n\ndef get_base():\n    return _Base\n',
    'top/app/sub.py': 'from .helper import get_base\n\nBase = get_base()\n\n\nclass Sub(Base):\n    pass\n',
  },
  'a module whose name is put together': {
    'app/backends/sql.py': 'class Base:\n    pass\n',
    'app/sub.py': 'import importlib\n\nBase = importlib.import_module(f"app.backends.{kind}").Base\n\n\nclass Sub(Base):\n    pass\n',
  },
  'a fixture of a pytest plugin': {
    'lib/storage.py': 'class Base:\n    pass\n',
    'app/conftest.py': 'pytest_plugins = ["app.fixtures.db"]\n',
    'app/fixtures/db.py': 'import pytest\nfrom lib.storage import Base as _Base\n\n\n@pytest.fixture(name="Base")\ndef base():\n    return _Base\n',
    'app/unit/sub.py': 'def test_sub(Base):\n    class Sub(Base):\n        pass\n',
  },
  "Django's AUTH_USER_MODEL": {
    'accounts/models.py': 'class User:\n    pass\n',
    'accounts/sub.py': 'from django.conf import settings\n\nUser = apps.get_registered_model(*settings.AUTH_USER_MODEL.split("."))\n\n\nclass Sub(User):\n    pass\n',
  },
  'a Django model named in lower case': {
    'accounts/models.py': 'class User:\n    pass\n',
    'accounts/sub.py': 'User = apps.get_model("accounts.user")\n\n\nclass Sub(User):\n    pass\n',
  },
};

const SUB = '\n\nclass Sub(Base):\n    pass\n\n\ndef use():\n    Sub.make()\n';
const MAKES = '    @classmethod\n    def make(cls):\n        return cls()\n';

/** A base imported from a module of the project that has it from outside, in a project with a `Base` of its own. */
const PASSED_ON: Record<string, Record<string, string>> = {
  'by one module': { 'app/db.py': 'from acme import Base\n', 'app/sub.py': `from app.db import Base${SUB}` },
  'by two modules': { 'app/db.py': 'from acme import Base\n', 'app/api.py': 'from .db import Base\n', 'app/sub.py': `from .api import Base${SUB}` },
  'by a package': { 'app/db/__init__.py': 'from .core import Base\n', 'app/db/core.py': 'from acme.orm import Base\n', 'app/sub.py': `from app.db import Base${SUB}` },
  'under another name': { 'app/db.py': 'from acme import Model as Base\n', 'app/sub.py': `from app.db import Base${SUB}` },
  'from either of two packages': { 'app/db.py': 'try:\n    from acme import Base\nexcept ImportError:\n    from acme_old import Base\n', 'app/sub.py': `from app.db import Base${SUB}` },
  'to a class in a function': { 'app/db.py': 'from acme import Base\n', 'app/sub.py': 'def use():\n    from app.db import Base\n    class Sub(Base):\n        pass\n    Sub.make()\n' },
};

/** The same where a module on the way, or the file, could mean the project's class: the link stays. */
const NOT_PASSED_ON: Record<string, Record<string, string>> = {
  'the module has it from the project': { 'app/db.py': 'from lib.storage import Base\n', 'app/sub.py': `from app.db import Base${SUB}` },
  'the module falls back on it': { 'app/db.py': 'try:\n    from acme import Base\nexcept ImportError:\n    from lib.storage import Base\n', 'app/sub.py': `from app.db import Base${SUB}` },
  'the file falls back on it': { 'app/db.py': 'from acme import Base\n', 'app/sub.py': `try:\n    from app.db import Base\nexcept ImportError:\n    from lib.storage import Base${SUB}` },
  'the module star-imports it after': { 'app/db.py': 'from acme import Base\nfrom lib.storage import *\n', 'app/sub.py': `from app.db import Base${SUB}` },
  'the file star-imports it after': { 'app/db.py': 'from acme import Base\n', 'app/sub.py': `from app.db import Base\nfrom lib.storage import *${SUB}` },
};

describe('a Python base a module of the project passes on', () => {
  const read = async (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-passed-on-'));
    let graph: CodeGraph | undefined;
    try {
      for (const [rel, text] of Object.entries({ 'app/__init__.py': '', 'lib/storage.py': `class Base:\n${MAKES}`, 'lib/other.py': `class Other:\n${MAKES}`, ...files })) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      }
      graph = await CodeGraph.init(dir, { index: true });
      const to = (id: string, kind: string) => graph!.getOutgoingEdges(id).filter((e) => e.kind === kind)
        .map((e) => graph!.getNode(e.target)!).filter((n) => n.kind !== 'function').map((n) => `${n.filePath}:${n.name}`);
      const own = graph.getNodesInFile('app/sub.py');
      return { bases: to(own.find((n) => n.name === 'Sub' && n.kind === 'class')!.id, 'extends'), calls: to(own.find((n) => n.name === 'use')!.id, 'calls') };
    } finally {
      graph?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it.each(Object.keys(PASSED_ON))('is no class of another file when it comes from outside: %s', async (name) => {
    expect(await read(PASSED_ON[name]!)).toEqual({ bases: [], calls: [] });
  });

  it.each(Object.keys(NOT_PASSED_ON))('keeps its class: %s', async (name) => {
    expect(await read(NOT_PASSED_ON[name]!)).toEqual({ bases: ['lib/storage.py:Base'], calls: ['lib/storage.py:make'] });
  });
});

describe('a Python base looked up while the file runs', () => {
  it.each(Object.keys(LOOKED_UP))('keeps its class: %s', async (name) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-looked-up-'));
    let graph: CodeGraph | undefined;
    try {
      for (const [rel, text] of Object.entries(LOOKED_UP[name]!)) {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), text);
      }
      graph = await CodeGraph.init(dir, { index: true });
      const sub = graph.getNodesByName('Sub').find((n) => n.kind === 'class')!;
      const parents = graph.getOutgoingEdges(sub.id).filter((e) => e.kind === 'extends').map((e) => graph!.getNode(e.target)?.filePath);
      expect(parents).toEqual([Object.keys(LOOKED_UP[name]!)[0]]);
    } finally {
      graph?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a Python base the file binds itself', () => {
  // The file has a `Base` of its own, so in a project apart: elsewhere the name has one class.
  it('is no class of another file where another function declares one', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-py-rebound-own-'));
    fs.writeFileSync(path.join(dir, 'storage.py'), 'class Base:\n    @classmethod\n    def make(cls):\n        return cls()\n');
    fs.writeFileSync(path.join(dir, 'other.py'), 'class Other:\n    @classmethod\n    def make(cls):\n        return cls()\n');
    fs.writeFileSync(path.join(dir, 'stand_in.py'),
      'import storage\n\ntry:\n    Base = storage.Base\nexcept AttributeError:\n    class Base:\n        pass\n\n\nclass Either(Base):\n    pass\n\n\ndef through_either():\n    Either.make()\n');
    fs.writeFileSync(path.join(dir, 'nested.py'),
      'def one(make):\n    class Base:\n        pass\n    return make(cls=Base)\n\n\ndef two(make):\n    Base = make()\n    class Sub(Base):\n        pass\n');
    fs.writeFileSync(path.join(dir, 'shadowed.py'),
      'from storage import Base\n\n\ndef build():\n    class Base:\n        pass\n    class Sub(Base):\n        pass\n');
    const own = await CodeGraph.init(dir, { index: true });
    try {
      const parents = (file: string, name: string) => own.getOutgoingEdges(own.getNodesInFile(file).find((n) => n.name === name && n.kind === 'class')!.id)
        .filter((e) => e.kind === 'extends').map((e) => own.getNode(e.target)!.filePath);
      expect(parents('nested.py', 'Sub')).not.toContain('storage.py');
      expect(parents('shadowed.py', 'Sub')).not.toContain('storage.py');
      // A stand-in for the class is no reason to take its methods away.
      const caller = own.getNodesInFile('stand_in.py').find((n) => n.name === 'through_either')!;
      expect(own.getOutgoingEdges(caller.id).filter((e) => e.kind === 'calls').map((e) => own.getNode(e.target)!.filePath)).toContain('storage.py');
    } finally {
      own.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(Object.keys(REBOUND))('is no class of another file: %s', (name) => {
    expect(bases(`rebound/${name}.py`, 'Sub')).not.toContain(LINKED);
  });

  it.each(Object.keys(KEPT))('keeps the class it can hold: %s', (name) => {
    expect(bases(`kept/${name}.py`, 'Sub')).toEqual([LINKED]);
  });

  it.each(Object.keys(LEFT))('is left as it was where the file imports that module: %s', (name) => {
    expect(bases(`left/${name}.py`, 'Sub')).toEqual([LINKED]);
  });

  it("keeps the project's user class behind Django's get_user_model()", () => {
    expect(bases('accounts/staff.py', 'Staff')).toEqual(['accounts/models.py:User']);
    expect(bases('accounts/second.py', 'Second')).toEqual(['accounts/models.py:User']);
  });

  it('keeps a Django model looked up by its app', () => {
    expect(bases('accounts/proxy.py', 'Proxy')).toEqual(['accounts/models.py:User']);
  });

  it('keeps the class a fixture of conftest.py can hand over', () => {
    expect(bases('fixtures/unit/test_sub.py', 'Sub')).toEqual([LINKED]);
  });

  // `make` is on two classes, so no lone candidate picks one.
  it('is not where a call through the class goes', () => {
    expect(calls('app/rebound.py', 'through_a_rebound')).toEqual([]);
    expect(calls('app/calls.py', 'through_the_project')).toEqual(['Base::make']);
    expect(calls('app/calls.py', 'through_both')).toEqual(['Base::make']);
  });

  it('is read again when an edit adds or removes the binding', async () => {
    const plain = 'import os\n\n\nclass Sub(Base):\n    pass\n';
    write('app/edited.py', plain);
    await cg.sync();
    expect(bases('app/edited.py', 'Sub')).toEqual([LINKED]);
    write('app/edited.py', plain.replace('\n\n\n', '\n\nBase = make()\n\n\n'));
    await cg.sync();
    expect(bases('app/edited.py', 'Sub')).toEqual([]);
    write('app/edited.py', plain);
    await cg.sync();
    expect(bases('app/edited.py', 'Sub')).toEqual([LINKED]);
  });
});
