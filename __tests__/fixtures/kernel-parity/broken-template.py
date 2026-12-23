"""A project template: placeholders a generator fills in, so the file as
written is not Python, and its tree has errors throughout."""
{% if cookiecutter.use_celery == "y" %}
from celery import Celery
{%- endif %}
from {{ cookiecutter.project_slug }}.users.models import User
import {{cookiecutter.project_slug}}.config

APP_NAME = "{{ cookiecutter.project_name }}"
DEBUG = {{ cookiecutter.debug }}


class {{ cookiecutter.class_name }}Config(AppConfig):
    name = "{{ cookiecutter.project_slug }}.users"
    verbose_name = _("Users")

    def ready(self):
        {%- if cookiecutter.use_signals == "y" %}
        import {{ cookiecutter.project_slug }}.users.signals  # noqa F401
        {%- endif %}
        register(self)


def {{ cookiecutter.function_name }}(request):
    return render(request, "{{ cookiecutter.template }}.html")


{% for model in cookiecutter.models %}
class {{ model }}(Model):
    pass
{% endfor %}

urlpatterns = [
    path("", view, name="home"),
    {%- if cookiecutter.use_api == "y" %}
    path("api/", include(api_urls)),
    {%- endif %}
]
