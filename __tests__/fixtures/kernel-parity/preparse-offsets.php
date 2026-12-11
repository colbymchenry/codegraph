<html>
<head><title><?php echo $title{0}; ?></title></head>
<body>
<p>Not code: $inline{0} and $this->name{1}</p>
<?php
/**
 * String offsets with braces, as PHP before 8.0 wrote them (#3299).
 * In a comment: $comment{0} and $this->doc{1} stay.
 */
#[Attribute]
class Legacy
{
    private $name = 'legacy';
    private $codes = array();

    public function first($s)
    {
        // $line{0} in a line comment
        # $hash{0} in a hash comment
        return $s{0} . $this->name{0} . $this->codes{$s{1}};
    }

    public function last($s)
    {
        $n = strlen($s);
        return $s{$n - 1} . $s{ ($n > 1) ? 1 : 0 };
    }

    public function quoted($s)
    {
        $a = '$single{0}';
        $b = "$double{0} {$s} ${s}";
        $c = `$tick{0}`;
        return $a . $b . $c . $s{0};
    }

    public function heredoc($s)
    {
        $html = <<<HTML
  <a href="{$s{0}}">$s{1}</a>
  HTMLX is not the end
HTML;
        $raw = <<<'RAW'
$raw{0}
RAW;
        $quoted = <<<"Q"
$q{0}
Q
        ;
        return $html . $raw . $quoted . $s{2};
    }

    public function dynamic($o, $n)
    {
        return $o->{$n} . ${'var'} . $o->$n{0};
    }

    public function unclosed($s)
    {
        return $s{0};
    }
}

function helper($str) {
    if ($str{0} == '#') {
        return substr($str, 1);
    }
    return $str{strlen($str) - 1};
}
?>
<p><?= $tail{0} ?></p>
<? $short{0}; ?>
</body>
</html>
