using System;
using static System.Math;
using Alias = Ns.Thing;

namespace Shapes.Broken
{
    /// <summary>A class whose members break one at a time.</summary>
    [Serializable]
    public class Widget : Base<Thing>, IWidget
    {
        private const int MAXV = 3;
        private static readonly string Label = "w";
        private readonly List<Item> _items = new();

        public Widget(IRepo repo) : base(repo) { Init(repo.Get()); }

        public int Count { get => _items.Count(; }
        public Item Current => new();

        public static Widget Create() => new Widget(null);

        public void Run()
        {
            Create().Start();
            _maybe?.Send(;
            Helper.Do(MAXV, Handler);
            var n = new Ns.Thing<int>(;
            var m = Mode.Value;
        }

        void Broken(int x { Fix(x); }

        void Handler() { Label.Trim(); }

        Foo : P { get; }
    }

    enum Mode : byte { Value, = 2, Other }

    interface IWidget { void Run(); void Stop(; }

    struct Pair { int a; void M() { N(; } }

    class Last { void Go() { Run(); } void Stop() { Halt(; } }
}
