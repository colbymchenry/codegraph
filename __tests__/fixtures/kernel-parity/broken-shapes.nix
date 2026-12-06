# Shapes of a broken Nix file (kernel-error-trees.md, Nix's section): each
# error is kept inside one binding, so the rest of the file still parses.
{ config, lib, pkgs, ... }@args:

let
  helper = x: y: lib.mkIf x y;
  broken = ;
  inherit (lib) mkOption types;
  tmp = import ./lib/tmp.nix { inherit pkgs; };
  later = f 1 2;
in
{
  imports = [ ./hardware.nix ../common ./with-${later}.nix (import ./d.nix) ];

  options.services.foo = {
    enable = mkOption { type = types.bool; default = false; };
    package = lib.mkPackageOption pkgs "foo" { };
    missing = ;
    description = "interpolated ${lib.escape [ "x" ] "y"} text";
  };

  config = lib.mkIf config.services.foo.enable {
    environment.systemPackages = [ pkgs.foo (pkgs.callPackage ./pkgs/bar.nix { }) ];
    systemd.services.foo.serviceConfig.ExecStart = "${pkgs.foo}/bin/foo --flag";
    "quoted key" = builtins.toString 1;
    ${dynamic} = f 1;
    a.${b}.c = g 2;
    a. = 3;
    = 4;
    inherit tmp helper;
    inherit (pkgs) hello # a comment in the list
      git;
    inherit ;
    fn = { a, b ? 1, ... }@inner: a + b;
    curried = x: y: z: x y z;
    noBody = x: ;
    call = callPackage ../tools/baz { };
    nested = rec { x = 1; y = x + ; z = h x; };
    stray = f $ g;
    apply = (m n) o (p q;
  };

  tail = h 3
}
