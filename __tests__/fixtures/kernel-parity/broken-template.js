// A page script with server-side templating left in it.
var config = <%= JSON.stringify(config) %>;
var user = {{ user | json }};

function init() {
  render(config, user);
  {% if debug %}
  enableDebug();
  {% endif %}
}

$(document).ready(function () {
  init();
  $('#save').on('click', save);
});

function save() {
  $.post('/save', collect());
}
