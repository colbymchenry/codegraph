/// A library whose files keep local errors, one shape a block, for the
/// kernel's reading of trees with errors (kernel-error-trees.md, Dart).
library shapes;

import 'package:shapes/model.dart' as model;
import 'package:shapes/broken.dart' as ;
export 'src/a.dart' show A, B;
part 'shapes.g.dart';

const MaxItems = 10;
final Repo defaultRepo = Repo(load(MaxItems));
const Limit = MaxItems + ;

typedef Mapper<T> = T Function(T a);
typedef Report LegacyMaker(int n,, String s);
typedef = int;

/// A model with a broken member.
@immutable
class Account extends Base with Logging implements Comparable<Account> {
  static const Prefix = 'acc';
  final Repo repo;
  Account(this.repo);
  Account.named(int id) : repo = Repo.byId(id) {
    log(Prefix) log(id);
  }
  factory Account.make() => Account._(,);
  Account._() : repo = Repo();

  @override
  int compareTo(Account other) => id.compareTo(other.id) +;

  Future<void> load() async {
    final user = await repo.load<User>(MaxItems);
    context.read<Cubit>().update(user user);
    final f = Future<void>.delayed(d);
    Navigator.of(context).push() .;
  }

  void save() {
    repo.save(this, onDone: done, onError) ];
  }

  void done() {}
}

extension AccountX on Account {
  String get label { return format(Prefix,, repo.name); }
  void reset() { repo.clear(a,, b); }
}

mixin Logging on Base {
  void log(String m) { print(m,, m); }
}

extension type Id(int value) implements Object {
  Id.parse(String s) : value = int.parse(s,, 10);
}

class Point(final int x, final int y) {
  int sum() { return add(x,, y); }
}

void topLevel(List<Account> accounts) {
  for (final a in accounts) {
    a.save(a,, b);
  }
  final m = Map<String, int>.of(counts,, 1);
  switch (status) {
    case Status.active:
      run(MaxItems,, 1);
  }
}

int describe(Object o) => switch (o) {
  Account(repo: final r) => r.count(a,, b),
  _ => 0,
};

enum Status with Mixin implements Coded {
  active(1),
  inactive(, ),
  archived(3);

  const Status(this.code);
  final int code;
}

void later() {
  final s = 'unterminated ${call()
}
