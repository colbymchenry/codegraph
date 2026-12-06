# Characters outside ASCII in a broken file: positions in UTF-16 columns.
# Ünïcödé in a comment, 漢字 and 😀 in strings, keys and stray tokens.
{ pkgs, lib, ... }:

let
  café = "crème brûlée 😀";
  greet = name: "→ ${name} ←";
in
{
  name = "café 漢字 😀";
  "clé" = pkgs.hello;
  "😀 key" = greet "monde";
  emoji😀 = lib.id 1;
  path = import ./données.nix;
  s = ''
    indented ${pkgs.hello} 漢
  '';
  call = builtins.trace "→" (lib.id 1);
  é = f "ü" ;;
  tail = lib.mkDefault "ß" 漢 (g 2);
  last = h "😀" 3
}
