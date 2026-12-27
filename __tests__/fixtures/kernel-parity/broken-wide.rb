# Grüße: a Ruby file with a parse error and characters outside ASCII. Ruby is
# on policy Ascii, so the kernel defers it; repaired, it is clean and read.
class Grüße
  def hallo(name)
    greet("ü😀", name
  end

  def tschüss
    wave
  end
end
