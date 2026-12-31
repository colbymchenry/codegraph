<?php
// Grüße: a broken file with characters outside ASCII defers (policy Ascii).
namespace App\Grüße;

class Begrüßung {
    public function sag(string $name): string {
        return grüße("ü😀" . $name;
    }
}

function grüße(string $s): string { return "Hallo $s"; }
