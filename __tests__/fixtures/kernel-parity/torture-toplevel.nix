# The file's expression is a call, not a module function: top-level attrsets
# handed to calls count as "returned" (isExported) because no binding is
# crossed on the way to the root.
lib.mkMerge [
  { topA = 1; topFn = x: helper x; }
  (lib.mkIf cond {
    topB = mkDefault "🎉🎉"; label = "é"; afterEmoji = wrap (inner 1);
    nested = { notExported = 2; };
  })
  (import ./part.nix { inherit lib; })
  (callPackage ./pkg { } // { extra = callPackages ../other.nix { }; })
  (f a b c d e (g 1) (h 2))
  (let local = 1; in { fromLet = local; inherit local; })
  (let { body = { inLetAttrset = 1; }; })
  (rec { recTop = 1; })
  ({ withDefault ? fallback 1, ... }: { fnBody = run withDefault; })
  [ (x: y: x) ]
]
