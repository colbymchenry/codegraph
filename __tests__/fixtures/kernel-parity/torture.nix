# Torture fixture for the nix kernel port (every hook branch).
{ pkgs, lib ? pkgs.lib.extend (self: super: { }), config ? { nested = mkDefault 1; }, ... }@args:

let
  # let bindings: not exported
  helper = x: y: lib.concat x y;
  curried = a: b: c: a + b + c;
  setFn = { name, value ? defaultOf name }: { inherit name value; };
  atFn = attrs@{ foo, ... }: foo;
  fnAt = { bar, ... } @ attrs: bar;
  commented = x: # trailing comment after colon
    builtins.map (y: y + 1) x;
  plain = 42;
  longValue = "0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789extra";
  exactly100 = "012345678901234567890123456789012345678901234567890123456789012345678901234567890123456789012345";
  emoji = "🎉🎉 ${toString plain}";
  inherit (pkgs) stdenv fetchurl;
  inherit plain2;
  dotted.path.value = mkOption { type = types.str; };
  "quoted-name" = 1;
  ${dynamicName} = 2;
  "${interp pkg}" = 3;
  nestedAttr = {
    inner = mkIf cfg.enable (doThing 1);
    innerFn = z: z;
    deeper = { deepest = call 2; };
  };
  recSet = rec { r1 = 1; r2 = r1 + 1; rf = q: q; };
  letSet = let { body = lb 1; lbx = 2; };
  listOfSets = [ { inList = 1; } (x: x) ];
  dup = 1; dup2 = { dup = 2; };
  imported = import ./sibling.nix;
  importedArgs = import ./with-args.nix { inherit pkgs; };
  builtinImported = builtins.import ../parent/file.nix;
  parenImport = import (./paren.nix);
  stringImport = import "./string.nix";
  singleQuoted = import ''./indented.nix'';
  dynImport = import ./dir/${name}.nix;
  spathImport = import <nixpkgs> { };
  absImport = import /etc/nixos/configuration.nix;
  homeImport = import ~/config.nix;
  importAlias = import;
  pkgA = callPackage ./pkgs/a.nix { };
  pkgB = pkgs.callPackage ../tools/b { inherit stdenv; };
  pkgC = callPackages ./pkgs/c.nix { };
  pkgD = callPackage pkgPath { };
  pkgE = self.callPackages ./e.nix { } // { extra = 1; };
  pkgF = callPackage (./paren-pkg.nix) { };
  pkgG = callPackage "./str-pkg.nix" { };
  parenCallee = (f x) y;
  selectOr = a.b or (fallback 1);
  selected = (mkThing 1).attr;
  interp = "${concat "a" "b"} and ${lib.optionalString true "x"}";
  indented = ''
    ${builtins.toJSON { a = 1; }}
  '';
  withExpr = with pkgs; [ hello (wrap world) ];
  assertExpr = assert check 1; result 2;
  ifExpr = if cond 1 then yes 2 else no 3;
  hasAttr = x ? y && !(neg z);
  binop = f 1 ++ g 2 // h 3;
  mapped = map (x: transform x) items;
  nestedApply = outer (inner 1) (other 2) 3;
  chainSelect = lib.attrsets.mapAttrs' (n: v: nameValuePair n v) set;
in
{
  # returned attrset members: exported
  options.services.foo = {
    enable = lib.mkEnableOption "foo";
  };

  imports = [
    ./hardware.nix
    ../common
    ./dir/${host}.nix
    "./string-entry.nix"
    (./paren-entry.nix)
    someVar
    /absolute/entry.nix
    # a comment in the list
    ./after-comment.nix
  ];

  config.imports = [ ./config-import.nix ];
  modules = [ ./module-entry.nix ];
  imports2 = [ ./not-an-import.nix ];
  notList.imports = ./single.nix;

  inherit helper curried;
  inherit (lib) mkIf mkOption # inline comment
    "str-attr" ${interpAttr};

  config = lib.mkIf config.enable {
    systemd.services.foo = {
      script = "${pkgs.foo}/bin/foo";
      wantedBy = [ "multi-user.target" ];
    };
    environment.systemPackages = with pkgs; [ (callPackage ./inline.nix { }) ];
  };

  topFn = { a, b ? a + 1 }: { c = a; };
  exportedCurried = x: y: x;
  same = 1; same2 = x: x;
  "string key" = value;
}
