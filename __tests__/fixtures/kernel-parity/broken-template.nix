# A substitution template kept as a .nix file: `@name@` and `{{ name }}`
# placeholders are no Nix, so the tree has errors around each one.
{ stdenv, lib, fetchurl, @extraArgs@ }:

stdenv.mkDerivation rec {
  pname = "@pname@";
  version = "@version@";

  src = fetchurl {
    url = "https://example.org/${pname}-${version}.tar.gz";
    hash = @hash@;
  };

  buildInputs = [ @buildInputs@ ];

  postInstall = ''
    substituteInPlace $out/bin/@pname@ --replace @shell@ ${stdenv.shell}
  '';

  passthru.tests = import ./tests.nix { inherit @pname@; };

  meta = with lib; {
    description = "{{ cookiecutter.description }}";
    license = licenses.{{ cookiecutter.license }};
    maintainers = [ maintainers.@maintainer@ ];
  };
}
