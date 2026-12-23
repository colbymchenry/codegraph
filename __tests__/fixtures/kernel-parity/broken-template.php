<?php
// A page template: islands of code in page text, the alternative syntax across
// islands, short echo tags, a short open tag, a heredoc, an old string offset.
require_once 'includes/header.php';

function render_row($row) {
    return '<tr><td>' . esc($row['name'] . '</td></tr>';
}

function first_char($s) {
    return $s{0};
}
?>
<html>
<body>
<?php if ($user): ?>
  <h1><?= esc($user->name) ?></h1>
  <h2><?= $user-> ?></h2>
  <?php foreach ($rows as $row): ?>
    <?= render_row($row) ?>
  <?php endforeach; ?>
<?php else: ?>
  <p><?= t('Please log in') ?></p>
<?php endif ?>
<? echo footer_links(; ?>
<?php
$html = <<<HTML
  <div class="{$cls}">{$this->title()}</div>
HTML;
class Widget {
    public function render() { return tpl('widget', ; }
    public function title() { return $this->name{0}; }
}
?>
<script>var x = "<?= json_encode($data ?>";</script>
</body>
</html>
