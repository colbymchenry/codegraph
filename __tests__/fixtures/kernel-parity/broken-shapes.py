"""A module whose tree has errors of the shapes the Python walker meets.

Each block is one shape of the Python table in kernel-error-trees.md. The
errors are local, so the code around each survives into the tree; the
brackets that never close (they swallow the rest of a file) come last.
"""
import os, sys
from collections import OrderedDict, defaultdict
from . import
import a.
from .models import Thing as

CONSTANT_A = compute(1, 2)
OTHER_VALUE = [handler, Thing]


def missing_colon(x)
    return helper(x).run()


# A name that is not an identifier.
def 1st_function():
    pass


class 2Bad:
    pass


class Shape(Base[str], Mixin):
    """A class whose method headers are broken."""

    def area(self):
        return self.width * self.height

    @staticmethod
    def make(:
        return Shape()

    @property
    def name(self)
        return self._name

    def $weird(self):
        return 1


@decorator
def (args):
    run(args)


@app.route("/x")
@cache
def view(request):
    data = request.get_json()
    return jsonify(data) $


def empty_body():

def after_empty():
    return 1


def assignment_shapes():
    x =
    = 1
    y, = values
    z: int =
    return x


def trailing_operators():
    total = a +
    return total *


handlers = {"a": on_a, "b": on_b}
callbacks = [on_a, on_b]
result = dispatch(on_a, key=on_b)
self.registry = registry


async def fetcher(url:
    await session.get(url)


if True
    configure()
elif:
    other()
else
    fallback()

for item in :
    use(item)

while x <
    step()

try:
    risky()
except ValueError, err:
    log(err)
finally
    cleanup()

with open(path) as :
    read()

$ = 5
x = y ? 1 : 2
x = `repr`
print "py2", x


class Incomplete(Base,
    def inner(self):
        return call_without_arguments(


def never_closed(a, b=(1, 2:
    """Its docstring."""
    handlers = {"c": on_c,
    second = make(
    third = obj.method(
    s = "never closed
    t = '''also never
    closed
